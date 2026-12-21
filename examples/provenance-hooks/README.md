# Provenance Hooks Example (`#1962`)

Reference PLUR extension (`apiVersion: 1`) showing how to observe memory mutations with an `afterWrite` hook, store a hash-chained append-only audit trail in `ctx.records`, and expose a `verify` operation plus a `plur extensions doctor` check.

## Usage

```ts
import { Plur } from '@plur-ai/core'
import provenanceHooksExample from './index.js'

const plur = new Plur({
  extensions: [{
    extension: provenanceHooksExample,
    permissions: ['memory-text', 'operations'],
  }],
})
await plur.ready()
await plur.learn('Prefer explicit migrations over auto-sync in production')
const report = await plur.callExtension('example-provenance-hooks', 'verify', {})
```
