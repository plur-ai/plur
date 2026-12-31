# @plur-ai/cline

[PLUR](https://plur.ai) memory for [Cline](https://cline.bot): correct it once, and it remembers in the next session, here and in every other tool that uses PLUR.

Not published yet. Tested with the Cline SDK 0.2.3.

## Install

```bash
cline plugin install npm:@plur-ai/cline
cd my-project && plur folders set . --on
cline
```

Tell it "always deploy with blue-green", start a new session, and ask how to deploy.

## What it does

- **Memories in the prompt.** Those that fit your message are added to it in each request to the model. They are not written into the conversation. Cline gives a plugin little time, so when loading is slow, the memories arrive with a later request of the same turn.
- **Tools.** `plur_recall`, `plur_learn` and `plur_feedback`. The folder sets the scope; the model cannot choose another one.
- **Learning.** Corrections you write ("no, use pnpm, not npm") and what the agent lists under "🧠 I learned:" are saved, marked as inferred. `auto_learn: false` in `config.yaml` turns this off.

If PLUR fails, the agent goes on without memories.

## Where it works

PLUR works only in folders where you turned it on. In a folder without a decision the agent asks you once, and nothing is recalled or saved until you answer. You can also decide yourself:

```bash
plur folders set . --on                       # or --off
plur folders set . --on --scope project:app   # save to a scope of its own
```

The commands need the `plur` CLI: `npm install -g @plur-ai/plur`. Memories are plain files in `~/.plur`, shared with every other tool that uses PLUR. Set `PLUR_PATH` to use another store.
