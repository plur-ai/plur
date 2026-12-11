"""
Multi-turn meta-engram extraction pipeline.

Pipeline state persists to ~/.plur/meta-pipeline-{session_id}.json
after each stage transition. Resumes on crash. 24h total TTL; 10-minute
per-stage TTL resets the pipeline if the LLM fails to call submit_analysis.
"""

import json
import logging
import os
import time
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)


@dataclass
class MetaPipelineState:
    session_id: str
    stage: int = 0
    engrams: list[dict] = field(default_factory=list)
    clusters: list[dict] = field(default_factory=list)
    pending_prompts: list[str] = field(default_factory=list)
    collected_responses: list[str] = field(default_factory=list)
    meta_engrams: list[dict] = field(default_factory=list)
    dry_run: bool = False
    created_at: float = field(default_factory=time.time)
    stage_updated_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict) -> "MetaPipelineState":
        return cls(**{k: v for k, v in data.items() if k in cls.__dataclass_fields__})


_STATE_TTL_SECONDS = 86400  # 24 hours total
_STAGE_TTL_SECONDS = 600    # 10 minutes per stage before auto-reset
_MUST_CALL_MSG = (
    "You MUST call plur_meta_submit_analysis({'responses': [...]}) within this turn to proceed. "
    "Skipping this call will cause the pipeline to reset after 10 minutes."
)


class MetaPipeline:
    def __init__(self, bridge: Any, plur_path: str | None = None):
        self._bridge = bridge
        self._plur_path = plur_path or os.environ.get("PLUR_PATH") or os.path.expanduser("~/.plur")

    def _state_path(self, session_id: str) -> Path:
        return Path(self._plur_path) / f"meta-pipeline-{session_id}.json"

    def _load_state(self, session_id: str) -> MetaPipelineState | None:
        path = self._state_path(session_id)
        if not path.exists():
            return None
        try:
            data = json.loads(path.read_text())
            state = MetaPipelineState.from_dict(data)
            now = time.time()
            if now - state.created_at > _STATE_TTL_SECONDS:
                path.unlink(missing_ok=True)
                return None
            if now - state.stage_updated_at > _STAGE_TTL_SECONDS:
                logger.warning(
                    "meta-pipeline %s expired at stage %d (>%ds inactivity) — resetting",
                    session_id, state.stage, _STAGE_TTL_SECONDS,
                )
                path.unlink(missing_ok=True)
                return None
            return state
        except Exception:
            return None

    def _save_state(self, state: MetaPipelineState):
        path = self._state_path(state.session_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(state.to_dict()))

    def _cleanup_state(self, session_id: str):
        self._state_path(session_id).unlink(missing_ok=True)

    def _complete_empty(self, session_id: str, message: str) -> dict:
        self._cleanup_state(session_id)
        return {
            "status": "complete",
            "meta_engrams": [],
            "count": 0,
            "saved": 0,
            "failed": 0,
            "message": message,
        }

    def start_extraction(self, session_id: str, dry_run: bool = False) -> dict:
        existing = self._load_state(session_id)
        if existing and existing.stage > 0:
            if existing.stage == 5 and existing.meta_engrams and not existing.pending_prompts:
                return {
                    "status": "retry_pending",
                    "message": (
                        f"Previous run had {len(existing.meta_engrams)} unfinished "
                        f"meta-engram saves. Call submit_analysis with an empty "
                        f"body ([]) to retry them."
                    ),
                    "stage": 5,
                    "failed_engrams": existing.meta_engrams,
                }
            return {
                "status": "resuming",
                "message": f"Pipeline interrupted at stage {existing.stage}/6. Resuming.",
                "stage": existing.stage,
                "prompts": existing.pending_prompts,
            }

        engrams = self._bridge.list_engrams().get("engrams", [])
        if len(engrams) < 5:
            return {
                "status": "insufficient_data",
                "message": f"Need at least 5 engrams for meta-extraction, found {len(engrams)}.",
            }

        prompts = [
            f"Extract relational triples from this engram:\n"
            f"ID: {engram['id']}\n"
            f"Statement: {engram['statement']}\n"
            f"Domain: {engram.get('domain', 'unknown')}\n\n"
            f"Return JSON: {{\"id\": \"{engram['id']}\", \"subject\": \"...\", "
            f"\"predicate\": \"...\", \"object\": \"...\", \"outcome\": \"...\"}}"
            for engram in engrams
        ]
        state = MetaPipelineState(
            session_id=session_id, stage=1, engrams=engrams,
            pending_prompts=prompts, dry_run=dry_run,
        )
        self._save_state(state)
        logger.info("meta-pipeline %s started at stage 1 (%d engrams)", session_id, len(engrams))
        return {
            "status": "prompts_ready",
            "stage": 1,
            "stage_name": "structural_analysis",
            "total_stages": 6,
            "prompts": prompts,
            "message": (
                f"Process these {len(prompts)} prompts and "
                "call plur_meta_submit_analysis({'responses': [...]}) within this turn to proceed. "
                "Skipping this call will cause the pipeline to reset after 10 minutes."
            ),
        }

    def _collect_responses(self, state: MetaPipelineState, responses: list[str] | None) -> None:
        """Append deduplicated responses unless in retry-only stage 5."""
        if state.stage == 5:
            if responses:
                logger.warning(
                    "meta_pipeline: stage-5 submit_analysis received %d response(s); "
                    "ignoring (stage 5 is retry-only, operates on preserved engrams)",
                    len(responses),
                )
            return
        seen = set(state.collected_responses)
        for r in (responses or []):
            if r not in seen:
                seen.add(r)
                state.collected_responses.append(r)

    def _advance_stage_1(self, state: MetaPipelineState) -> dict:
        state.stage = 2
        clusters = self._cluster_triples(state.collected_responses)
        state.clusters = clusters
        state.collected_responses = []
        if not clusters:
            return self._complete_empty(state.session_id, "No clusters found.")

        prompts = [
            f"Find the common relational skeleton across these engrams:\n"
            f"{chr(10).join(f'- {m}' for m in cluster.get('members', []))}\n\n"
            f"Return JSON: {{\"cluster_id\": {i}, \"skeleton\": \"...\", "
            f"\"systematicity\": <1-5>, \"alignment_scores\": [...]}}"
            for i, cluster in enumerate(clusters)
        ]
        state.stage = 3
        state.pending_prompts = prompts
        state.stage_updated_at = time.time()
        self._save_state(state)
        logger.info("meta-pipeline %s advanced to stage 3 (%d clusters)", state.session_id, len(clusters))
        return {
            "status": "prompts_ready",
            "stage": 3,
            "stage_name": "structural_alignment",
            "prompts": prompts,
            "message": f"Process these {len(prompts)} alignment prompts. " + _MUST_CALL_MSG,
        }

    def _advance_stage_3(self, state: MetaPipelineState) -> dict:
        state.stage = 4
        aligned = self._filter_alignments(state.collected_responses)
        state.collected_responses = []
        if not aligned:
            return self._complete_empty(state.session_id, "No alignments passed quality gate.")

        prompts = [
            f"Formulate a meta-engram from this alignment:\n"
            f"Skeleton: {alignment}\n\n"
            f"Return JSON: {{\"statement\": \"...\", \"falsification\": \"...\", "
            f"\"domains\": [...], \"confidence\": <0-1>}}"
            for alignment in aligned
        ]
        state.pending_prompts = prompts
        state.stage_updated_at = time.time()
        self._save_state(state)
        logger.info("meta-pipeline %s advanced to stage 4 (%d alignments)", state.session_id, len(aligned))
        return {
            "status": "prompts_ready",
            "stage": 4,
            "stage_name": "formulation",
            "prompts": prompts,
            "message": f"Process these {len(prompts)} formulation prompts. " + _MUST_CALL_MSG,
        }

    def _advance_stage_4(self, state: MetaPipelineState) -> dict:
        state.stage = 5
        meta_engrams = self._parse_meta_engrams(state.collected_responses)
        state.meta_engrams = meta_engrams
        state.collected_responses = []
        if not meta_engrams:
            return self._complete_empty(state.session_id, "No meta-engrams passed formulation.")
        return self._save_and_finalize(state, meta_engrams, retry_round=False)

    def _advance_stage_5(self, state: MetaPipelineState) -> dict:
        if not state.meta_engrams:
            self._cleanup_state(state.session_id)
            return {
                "status": "error",
                "message": "Stage-5 retry called but no failed engrams preserved.",
            }
        return self._save_and_finalize(state, state.meta_engrams, retry_round=True)

    def submit_analysis(self, session_id: str, responses: list[str] | None) -> dict:
        state = self._load_state(session_id)
        if not state:
            return {
                "status": "no_active_pipeline",
                "message": "No extraction in progress. Call plur_extract_meta first.",
            }

        self._collect_responses(state, responses)
        handlers = {
            1: self._advance_stage_1,
            3: self._advance_stage_3,
            4: self._advance_stage_4,
            5: self._advance_stage_5,
        }
        handler = handlers.get(state.stage)
        if handler is None:
            self._cleanup_state(session_id)
            return {"status": "error", "message": f"Unexpected stage: {state.stage}"}
        return handler(state)

    # ------------------------------------------------------------------
    # save helpers
    # ------------------------------------------------------------------

    _MAX_CONSECUTIVE_SAVE_FAILURES = 3

    def _format_finalize_message(
        self,
        total: int,
        saved_count: int,
        failed_count: int,
        skipped_count: int,
        *,
        dry_run: bool,
        retry_round: bool,
        state_status: str,
    ) -> str:
        message = (
            f"Retry round: re-attempted {total} previously-failed meta-engrams."
            if retry_round
            else f"Extracted {total} meta-engrams."
        )
        if dry_run:
            return message + " (dry run — not saved)"
        if failed_count > 0 or skipped_count > 0:
            parts = [f"Saved {saved_count}"]
            if failed_count:
                parts.append(f"{failed_count} failed")
            if skipped_count:
                parts.append(f"{skipped_count} deferred (circuit breaker)")
            message += " " + ", ".join(parts) + "."
            if state_status == "preserved_for_retry":
                message += " Resubmit with an empty body to retry."
            elif state_status == "preservation_failed":
                message += " WARNING: state file write failed; retry data lost."
        return message

    def _save_and_finalize(
        self,
        state: "MetaPipelineState",
        engrams_to_save: list[dict],
        retry_round: bool,
    ) -> dict:
        """Run the save loop with a consecutive-failure circuit breaker, then
        either clean up state (all good) or preserve it for retry (partial)."""
        session_id = state.session_id
        saved_count = failed_count = skipped_count = consecutive_failures = 0
        failed_engrams: list[dict] = []
        circuit_broke = False

        if not state.dry_run:
            for idx, me in enumerate(engrams_to_save):
                if circuit_broke:
                    skipped_count += 1
                    failed_engrams.append(me)
                    continue
                try:
                    self._bridge.learn(
                        me["statement"],
                        scope="global",
                        type="architectural",
                        domain=me.get("domain", "meta"),
                        # security audit 2026-11-06: model-formulated, so injection-checked
                        claim_class="inferred",
                    )
                    saved_count += 1
                    consecutive_failures = 0
                except Exception as e:
                    failed_count += 1
                    consecutive_failures += 1
                    failed_engrams.append(me)
                    logger.warning(
                        "meta_pipeline: failed to save meta-engram (%s): %s",
                        me.get("statement", "")[:60], e, exc_info=True,
                    )
                    if consecutive_failures >= self._MAX_CONSECUTIVE_SAVE_FAILURES:
                        circuit_broke = True
                        remaining = len(engrams_to_save) - idx - 1
                        logger.warning(
                            "meta_pipeline: circuit-breaker tripped after %d "
                            "consecutive failures; deferring %d remaining engrams",
                            consecutive_failures, remaining,
                        )

        if failed_count == 0 and skipped_count == 0:
            self._cleanup_state(session_id)
            state_status = "cleaned"
        else:
            state.meta_engrams = failed_engrams
            try:
                self._save_state(state)
                state_status = "preserved_for_retry"
            except Exception as save_err:
                logger.error(
                    "meta_pipeline: failed to persist retry state (%s); "
                    "in-memory failed_engrams returned but not recoverable on next session",
                    save_err, exc_info=True,
                )
                state_status = "preservation_failed"

        total = len(engrams_to_save)
        message = self._format_finalize_message(
            total, saved_count, failed_count, skipped_count,
            dry_run=state.dry_run, retry_round=retry_round, state_status=state_status,
        )
        return {
            "status": "complete",
            "meta_engrams": engrams_to_save,
            "count": total,
            "saved": saved_count,
            "failed": failed_count,
            "skipped": skipped_count,
            "failed_engrams": failed_engrams,
            "state": state_status,
            "circuit_broke": circuit_broke,
            "message": message,
        }

    def _cluster_triples(self, responses: list[str]) -> list[dict]:
        triples = []
        for resp in responses:
            try:
                triples.append(json.loads(resp))
            except (json.JSONDecodeError, KeyError):
                continue
        if len(triples) < 2:
            return []

        clusters: dict[str, list] = {}
        for triple in triples:
            key = triple.get("predicate", "unknown").lower().strip()
            clusters.setdefault(key, []).append(triple.get("statement", str(triple)))
        return [{"predicate": k, "members": v} for k, v in clusters.items() if len(v) >= 2]

    def _filter_alignments(self, responses: list[str]) -> list[str]:
        aligned = []
        for resp in responses:
            try:
                data = json.loads(resp)
                if data.get("systematicity", 0) >= 2:
                    aligned.append(data.get("skeleton", resp))
            except (json.JSONDecodeError, KeyError):
                continue
        return aligned

    def _parse_meta_engrams(self, responses: list[str]) -> list[dict]:
        results = []
        for resp in responses:
            try:
                data = json.loads(resp)
                if data.get("statement") and data.get("confidence", 0) > 0.3:
                    results.append(data)
            except (json.JSONDecodeError, KeyError):
                continue
        return results
