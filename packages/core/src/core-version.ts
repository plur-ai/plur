import { createRequire } from 'module'

/** The version in core's own package.json (beside `src` and `dist`), or undefined when core was bundled into something else. */
export const CORE_VERSION: string | undefined = (() => {
  const req = createRequire(import.meta.url)
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const pkg = req(rel) as { name?: string; version?: string }
      if (pkg.name === '@plur-ai/core') return pkg.version
    } catch { /* try next relative path */ }
  }
  return undefined
})()
