import { createRequire } from 'module'

/** The version in core's own package.json (beside `src` and `dist`), or undefined when core was bundled into something else. */
export const CORE_VERSION: string | undefined = (() => {
  try {
    const pkg = createRequire(import.meta.url)('../package.json') as { name?: string; version?: string }
    return pkg.name === '@plur-ai/core' ? pkg.version : undefined
  } catch { return undefined }
})()
