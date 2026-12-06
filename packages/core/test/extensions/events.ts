/** The events a hook test hands the runner, with the fields most tests do not care about. */
import type { AfterServeEvent, BeforeWriteEvent, ServedItem } from '../../src/index.js'

export const writeOf = (engram: BeforeWriteEvent['engram'], operation: BeforeWriteEvent['operation'] = 'learn'): BeforeWriteEvent => ({ operation, engram, store: 'primary' })

export const servedOf = (operation: AfterServeEvent['operation'], items: ServedItem[] = []): AfterServeEvent => ({ operation, task: 't', items, embedder: false })
