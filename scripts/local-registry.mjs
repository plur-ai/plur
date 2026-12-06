#!/usr/bin/env node
/**
 * A throwaway npm registry on 127.0.0.1 for install tests: serves the tarballs
 * in DIR as published (`latest` points at them) and sends every other request
 * to registry.npmjs.org. Nothing is published anywhere.
 *
 *   node scripts/local-registry.mjs DIR     prints http://127.0.0.1:<port>/ when ready
 */
import { createServer } from 'http'
import { createHash } from 'crypto'
import { execFileSync } from 'child_process'
import { readFileSync, readdirSync } from 'fs'
import { basename, join } from 'path'

const UPSTREAM = 'https://registry.npmjs.org'
const dir = process.argv[2]
const local = new Map() // name -> { manifest, file }
for (const f of readdirSync(dir).filter(f => f.endsWith('.tgz'))) {
  const manifest = JSON.parse(execFileSync('tar', ['-xzOf', join(dir, f), 'package/package.json'], { encoding: 'utf8' }))
  local.set(manifest.name, { manifest, file: join(dir, f) })
}

const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(req.url.split('?')[0]).slice(1)
    if (path.startsWith('-local/')) return res.end(readFileSync(join(dir, basename(path))))
    const entry = local.get(path)
    if (!entry) { res.writeHead(302, { location: UPSTREAM + req.url }); return res.end() }
    const { manifest, file } = entry
    const bytes = readFileSync(file)
    const upstream = await fetch(`${UPSTREAM}/${path.replace('/', '%2f')}`).then(r => (r.ok ? r.json() : {}))
    const dist = {
      tarball: `http://${req.headers.host}/-local/${basename(file)}`,
      integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
      shasum: createHash('sha1').update(bytes).digest('hex'),
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({
      name: path,
      versions: { ...upstream.versions, [manifest.version]: { ...manifest, dist } },
      'dist-tags': { ...upstream['dist-tags'], latest: manifest.version },
    }))
  } catch (err) {
    res.writeHead(502)
    res.end(String(err))
  }
})
server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/`))
