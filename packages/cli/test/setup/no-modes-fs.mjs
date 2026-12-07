// Preload (node --import): folders whose path starts with one of the prefixes
// in NO_MODES report 0777 whatever chmod did, as a Windows drive mounted in
// WSL without metadata does. Test only; nothing in the product reads NO_MODES.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const prefixes = (process.env.NO_MODES ?? '').split(':').filter(Boolean)
const real = fs.lstatSync
fs.lstatSync = (path, ...rest) => {
  const st = real(path, ...rest)
  if (st && typeof st.mode === 'number' && prefixes.some(p => String(path).startsWith(p))) st.mode |= 0o777
  return st
}
syncBuiltinESMExports()
