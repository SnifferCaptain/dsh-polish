import { createHash } from 'node:crypto'
import { submissionText } from './protocol.js'

function ledgerKey(id) {
  return createHash('sha256').update(id).digest('hex')
}

export function sourceLabel(card) { return `DSH reply #${card.seq}` }

// Reserve BEFORE admitting a native prompt. An interrupted request can leave a
// reservation without a message, never an automatically replayable message.
// Keep records across plugin unload; no timeout makes a reservation reusable.
export function createSubmissions({ table, find, send }) {
  const inFlight = new Set()
  const result = status => ({ status })
  return async function run(payload, signal) {
    const { action, sessionId, id, values } = payload
    const key = ledgerKey(id)
    const lookup = await find(sessionId, id, signal)
    if (!lookup) return result('unavailable')
    if (lookup.accepted) return result('sent')
    if (inFlight.has(key)) return result('pending')
    const saved = table.get(key)
    if (saved) return result(saved.status === 'sent' ? 'sent' : 'pending')
    if (action === 'status') return result('ready')
    const text = submissionText(lookup.card.spec, values, sourceLabel(lookup.card))
    if (!text) return result('invalid')
    signal.throwIfAborted()
    inFlight.add(key)
    try {
      await table.put(key, { status: 'pending' })
      signal.throwIfAborted()
      const receipt = await send({ requestId: id, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
      if (receipt?.accepted !== true) return result('pending')
      // Admission is authoritative. A failed second write leaves the durable
      // pending lock intact; it must not turn a known receipt into a retry.
      try { await table.put(key, { status: 'sent' }) } catch { /* recover via projection */ }
      return result('sent')
    } catch {
      // Storage failure or ambiguous delivery: never send again automatically.
      return result('pending')
    } finally {
      inFlight.delete(key)
    }
  }
}
