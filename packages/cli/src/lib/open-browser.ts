import { spawn } from 'node:child_process'
import { urlOpener } from '@plur-ai/core'

/** Open a URL in the platform's default browser. Best-effort. */
export function openBrowser(url: string): void {
  const [command, args] = urlOpener(url)
  try {
    // Detached and fully ignored: a browser that writes to our stdout would
    // corrupt --json output, and one that outlives us must not hold the pipe.
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    // A headless box has no browser. The address is printed either way.
    child.on('error', () => {})
    child.unref()
  } catch { /* as above */ }
}
