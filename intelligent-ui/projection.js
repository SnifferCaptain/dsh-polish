import { parseBlocks } from './protocol.js'

export const projectionKey = 'dshPolishIntelligentUi'
export const EMPTY = Object.freeze({ cards: Object.freeze({}), accepted: Object.freeze({}) })
const MAX_TURNS = 24
const MAX_WIRE_CHARS = 120_000
const MAX_SCAN_CHARS = 196_608
const requestPrefix = 'dsh-ui-v1-'

// Native prompt IDs are scoped by Session. A fork deliberately gets a distinct
// ID because it may inherit the parent's card and receipt.
export function requestId(sessionId, seq, textIndex, blockIndex) {
  return `${requestPrefix}${sessionId}-${seq}-${textIndex}-${blockIndex}`
}

export function init(header) {
  return { id: header.id, open: null, sizes: {}, total: 0, view: EMPTY }
}

// The model can split one fence across adjacent text parts, even in the
// marker itself. Parse each run once, never bridging reasoning or tool data.
// Address each opener by its original part and local ordinal: replay must not
// assign a second requestId to an already submitted form after an upgrade.
function readCards(sessionId, seq, content) {
  const items = []
  const seen = new Set()
  let remaining = MAX_SCAN_CHARS
  for (let i = 0; i < content.length && items.length < 2;) {
    if (content[i]?.type !== 'text' || typeof content[i].text !== 'string') { i++; continue }
    const first = i
    const parts = []
    while (content[i]?.type === 'text' && typeof content[i].text === 'string') {
      const text = content[i++].text
      remaining -= text.length
      if (remaining < 0) return items
      parts.push(text)
    }
    let part = 0, start = 0, index = 0
    const locate = offset => {
      while (offset >= start + parts[part].length) {
        start += parts[part++].length
        index = 0
      }
      return { textIndex: first + part, index: index++ }
    }
    for (const block of parseBlocks(parts.join(''), locate)) {
      const signature = JSON.stringify(block.spec)
      if (seen.has(signature)) continue
      seen.add(signature)
      const id = requestId(sessionId, seq, block.textIndex, block.index)
      items.push({ id, seq, ...block })
      if (items.length === 2) break
    }
  }
  return items
}

export function applyEvent(state, event) {
  const { type, data, seq } = event
  if (type === 'assistant/message') {
    if (data.interrupted || event.surfaceOp !== 'append' || !Number.isSafeInteger(data.turn)) return state
    const message = data.message
    if (!Array.isArray(message?.content) || message.role !== 'assistant' || message.source?.kind !== 'model') return state
    // A tool step may quote a perfectly valid example and then fail or be
    // corrected. Only the final model reply owns the completed Turn's cards.
    const items = message.content.some(part => part?.type === 'tool-call') ? [] : readCards(state.id, seq, message.content)
    if (!items.length) return state.open ? { ...state, open: null } : state
    return { ...state, open: { turn: data.turn, items } }
  }
  if (type === 'turn/end' && state.open?.turn === data.turn) {
    if (data.reason?.kind !== 'completed') return { ...state, open: null }
    const cards = { ...state.view.cards, [data.turn]: state.open.items }
    const sizes = { ...state.sizes }
    const accepted = { ...state.view.accepted }
    let total = state.total - (sizes[data.turn] || 0)
    total += sizes[data.turn] = JSON.stringify(state.open.items).length
    // A valid 1000-point labelled chart can exceed the history budget by
    // itself. Keep the newest bounded reply instead of evicting every card.
    const turns = Object.keys(cards).sort((a, b) => Number(a) - Number(b))
    for (let i = 0; i < turns.length - 1; i++) {
      if (turns.length - i <= MAX_TURNS && total <= MAX_WIRE_CHARS) break
      const key = turns[i]
      for (const card of cards[key]) delete accepted[card.id]
      total -= sizes[key]
      delete cards[key]
      delete sizes[key]
    }
    return { ...state, open: null, sizes, total, view: { cards, accepted } }
  }
  if (type === 'agent/inbox/spliced' || type === 'user/message') {
    const messages = type === 'user/message' ? [data] : (data.inserted ?? [])
    let accepted = state.view.accepted
    for (const message of messages) {
      const id = message.source?.rpcId
      if (message.source?.kind !== 'user' || typeof id !== 'string' || !id.startsWith(`${requestPrefix}${state.id}-`) || accepted[id]) continue
      if (Object.values(state.view.cards).some(cards => cards.some(card => card.id === id && card.spec.kind === 'form'))) accepted = { ...accepted, [id]: true }
    }
    return accepted === state.view.accepted ? state : { ...state, view: { ...state.view, accepted } }
  }
  return state
}
