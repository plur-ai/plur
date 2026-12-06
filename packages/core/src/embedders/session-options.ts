/**
 * `PLUR_MODEL_THREADS=<n>`: how many threads the model runtime uses for one
 * run. Unset, the runtime decides. With 1 it starts no thread pool, the
 * suspected cause of the "mutex lock failed" line some macOS processes print
 * at exit after using a model (#904); slower on long texts.
 */
export function modelSessionOptions(env: NodeJS.ProcessEnv = process.env): { session_options?: { intraOpNumThreads: number; interOpNumThreads: number } } {
  const n = Number(env.PLUR_MODEL_THREADS)
  return Number.isInteger(n) && n > 0 ? { session_options: { intraOpNumThreads: n, interOpNumThreads: n } } : {}
}
