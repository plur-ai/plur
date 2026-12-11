import type { Plugin } from '@opencode/plugin'
import { setupV2 } from './v2.js'

export { setupV2 }
export default { id: 'plur', setup: setupV2 } satisfies Plugin.Plugin
