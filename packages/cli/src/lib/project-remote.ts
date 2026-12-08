/**
 * The project-remote trust gate lives in `@plur-ai/core`
 * (`packages/core/src/project-remote.ts`), where every adapter can reach it.
 * This module is the CLI's import path for it; see the core file for why the
 * gate fails closed.
 */
export {
  projectRemoteRefusalNotice,
  resolveProjectRemote,
  resolveProjectRemoteFromConfig,
  projectRemoteWithheldNotice,
  type ProjectRemote,
} from '@plur-ai/core'
