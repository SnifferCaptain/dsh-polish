/** DSH appends the framed checkpoint directly to the Session. The only text
 * supplied by the compaction stream is the summary inside the core tags.
 * Prefix its first nonempty text block without touching reasoning, finish,
 * usage, provider metadata, history or the core's recent-message quote. */
export async function* prefixSummary(stream, prefix) {
  let first
  let sentDelta = false
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta' && chunk.text?.trim() && !sentDelta && (first === undefined || first === chunk.index)) {
      first = chunk.index
      sentDelta = true
      yield { ...chunk, text: prefix + '\n\n' + chunk.text }
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && chunk.block.text?.trim() && (first === undefined || first === chunk.index)) {
      first = chunk.index
      yield { ...chunk, block: { ...chunk.block, text: prefix + '\n\n' + chunk.block.text } }
    } else {
      yield chunk
    }
  }
}

export function isSummaryInstruction(text) {
  return /^you are (?:now acting as a compaction engine\b|performing a context checkpoint compaction\b)|^fold the following earlier messages\b/i.test(text.trimStart())
}
