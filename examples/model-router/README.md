# Model Router Example (`#1963`)

Reference PLUR extension (`apiVersion: 1`) demonstrating how to replace the removed core model-routing heuristic with a clean extension using `beforeServe`, `afterServe`, and custom `operations` (`route`, `stats`).

## Usage

```ts
import { Plur } from '@plur-ai/core'
import modelRouterExample from './index.js'

const plur = new Plur({
  extensions: [{
    extension: modelRouterExample,
    permissions: ['memory-text', 'operations'],
  }],
})
await plur.ready()
const recommendation = await plur.callExtension('example-model-router', 'route', {
  task: 'Design a distributed migration plan for the storage engine',
})
```
