/**
 * Text an extension adds for the model, as it appears in an injected block.
 *
 * The agent reads it beside the person's memories, so it is labelled with the
 * extension's name and quoted line by line, and what could end the quote, the
 * block around it or pass for a memory id is taken out.
 */
import type { ExtensionContextBlock } from './runner.js'

/** Extensions' text may take at most this share of an injection's budget, all extensions together. */
export const CONTEXT_BUDGET_SHARE = 0.25

/** What is kept free for text an `afterServe` hook may add, in tokens: one full block. */
export const AFTER_SERVE_RESERVE_TOKENS = 300

const LINE_BREAKS = /\r\n|[\r\n\u000b\u000c\u001c-\u001e\u0085\u2028\u2029]/g
// Controls (a tab aside), zero-width and direction-changing characters, tag characters.
const INVISIBLE = /[\u0000-\u0008\u000e-\u001b\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\u{e0000}-\u{e007f}]/gu

/** One extension's text, labelled and quoted. Empty when nothing readable is left. */
export function renderContextBlock(block: ExtensionContextBlock): string {
  const lines = block.text
    .replace(LINE_BREAKS, '\n')
    .replace(INVISIBLE, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    // `[ENG-…]` is how a memory is written.
    .replace(/\[(?=\s*(?:ENG|ABS|META)-)/gi, '(')
    .split('\n').map(l => l.trimEnd())
  if (lines.every(l => l.trim() === '')) return ''
  return [`Note from the extension "${block.extension}" (not a memory):`, ...lines.map(l => `> ${l}`.trimEnd())].join('\n')
}

/** Characters to tokens, as memories are counted. */
export const textTokens = (text: string): number => Math.ceil(text.length / 4)

/** Render the blocks that fit in `maxTokens`, in order; the rest are named in `dropped`. */
export function renderContext(blocks: readonly ExtensionContextBlock[], maxTokens: number): { texts: string[]; tokens: number; dropped: string[] } {
  const texts: string[] = []
  const dropped: string[] = []
  let tokens = 0
  for (const block of blocks) {
    const text = renderContextBlock(block)
    if (!text) continue
    // The blank line between blocks counts too.
    const cost = textTokens(`\n\n${text}`)
    if (tokens + cost > maxTokens) { dropped.push(block.extension); continue }
    texts.push(text)
    tokens += cost
  }
  return { texts, tokens, dropped }
}
