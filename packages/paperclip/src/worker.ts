import { runWorker } from '@paperclipai/plugin-sdk'
import { createPlugin, defaultDataDir } from './plugin.js'

const plugin = createPlugin(defaultDataDir(import.meta.dirname))

export default plugin
runWorker(plugin, import.meta.url)
