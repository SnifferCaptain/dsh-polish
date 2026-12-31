import assert from 'node:assert/strict'
import test from 'node:test'
import { applyEvent, init, requestId, projectionKey } from '../../intelligent-ui/projection.js'
import { createSubmissions } from '../../intelligent-ui/submission.js'
import { apply, Config } from 'dsh-polish/intelligent-ui'

const sessionId = 'test-session'
const id = requestId(sessionId, 25, 0, 0)
const form = { version: 1, kind: 'form', title: 'Order', columns: [{ id: 'qty', label: 'Quantity', type: 'number' }], rows: [{ id: 'tea', label: 'Tea', values: { qty: 2 } }] }
const values = { tea: { qty: 5 } }
const signal = new AbortController().signal
const args = { action: 'submit', sessionId, id, values }
const card = { id, seq: 25, textIndex: 0, index: 0, spec: form }
const message = (seq, turn, text, extra = {}) => ({ type: 'assistant/message', seq, surfaceOp: 'append', data: { turn, message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }] }, ...extra } })
const close = (turn, kind = 'completed') => ({ type: 'turn/end', data: { turn, reason: { kind } } })
const fence = '```dsh-ui\n' + JSON.stringify(form) + '\n```'
const start = () => init({ id: sessionId })

function fold(...events) { return events.reduce(applyEvent, start()) }
function memoryTable() {
  const records = new Map()
  return { get: key => records.get(key), put: async (key, value) => { records.set(key, value) } }
}

test('only completed assistant content is projected, not attempts or failed turns', () => {
  const open = fold(message(25, 2, fence))
  assert.deepEqual(open.view.cards, {})
  assert.deepEqual(applyEvent(open, close(2)).view.cards[2][0].id, id)
  assert.deepEqual(applyEvent(open, close(2, 'aborted')).view.cards, {})
  assert.deepEqual(fold(message(25, 2, fence, { interrupted: true }), close(2)).view.cards, {})
  assert.deepEqual(fold({ type: 'assistant/attempt', data: { turn: 2, text: fence } }, close(2)).view.cards, {})
  assert.deepEqual(fold(message(25, 2, fence.slice(0, -3)), close(2)).view.cards, {})
})

test('adjacent model text fragments form a single fence and retain existing submission IDs', () => {
  const parts = (...blocks) => message(25, 2, '', { message: {
    role: 'assistant', source: { kind: 'model' },
    content: blocks.map(block => typeof block === 'string' ? { type: 'text', text: block } : block),
  } })
  for (let split = 1; split < fence.length; split++) {
    const left = fence.slice(0, split), right = fence.slice(split)
    const pending = fold(parts(left, right))
    assert.deepEqual(pending.view.cards, {})
    assert.equal(applyEvent(pending, close(2)).view.cards[2][0].id, id)
  }
  assert.deepEqual(fold(parts('````markdown\n', fence, '\n````'), close(2)).view.cards, {})
  assert.deepEqual(fold(parts(fence.slice(0, -3), { type: 'reasoning', text: 'x' }, '```'), close(2)).view.cards, {})
  const previous = requestId(sessionId, 25, 2, 1)
  const state = fold(parts('Intro\n', '', '```dsh-ui\nnull\n```\n' + fence), close(2),
    { type: 'user/message', data: { source: { kind: 'user', rpcId: previous } } })
  assert.equal(state.view.cards[2][0].id, previous)
  assert.equal(state.view.accepted[previous], true)
})

test('tool steps and repeated model output do not create additional submit buttons', () => {
  const step = message(24, 2, fence)
  step.data.message.content.push({ type: 'tool-call', name: 'test' })
  assert.deepEqual(fold(step, close(2)).view.cards, {})
  assert.deepEqual(fold(message(23, 2, fence), message(24, 2, 'Correction'), close(2)).view.cards, {})
  const state = fold(step, message(25, 2, fence + '\n' + fence), close(2))
  assert.deepEqual(state.view.cards[2].map(card => card.id), [id])
})

test('a valid large chart does not evict itself; the next reply bounds retained history', () => {
  const chart = { version: 1, kind: 'chart', chart: 'scatter', title: 'History', series: Array.from({ length: 4 }, (_, n) => ({
    label: String(n), points: Array.from({ length: 250 }, (_, x) => ({ x, y: n, label: 'a'.repeat(120) })),
  })) }
  const state = fold(message(24, 1, '```dsh-ui\n' + JSON.stringify(chart) + '\n```'), close(1))
  assert.ok(state.total > 120000)
  assert.equal(state.view.cards[1][0].spec.series[3].points.length, 250)
  const next = [message(25, 2, fence), close(2)].reduce(applyEvent, state)
  assert.deepEqual(Object.keys(next.view.cards), ['2'])
})

test('replay restores the card ID and a historically inserted user receipt', () => {
  const receipt = { type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user', rpcId: id } }] } }
  const state = fold(message(25, 2, fence), close(2), receipt, { type: 'agent/inbox/spliced', data: { inserted: [], deleteCount: 1 } })
  assert.equal(state.view.accepted[id], true)
  assert.equal(applyEvent(state, { type: 'tool/result', data: {} }), state)
  assert.equal(JSON.parse(JSON.stringify(state)).view.cards[2][0].id, id)
  assert.notEqual(requestId('other-session', 25, 0, 0), id)
})

test('session projection retention is bounded', () => {
  let state = start()
  for (let i = 1; i <= 30; i++) state = [message(i * 2, i, fence), close(i)].reduce(applyEvent, state)
  assert.equal(Object.keys(state.view.cards).length, 24)
  assert.ok(state.view.cards[30])
  assert.equal(state.view.cards[1], undefined)
})

test('status and invalid fields never call the model; concurrent submissions call native prompt once', async () => {
  const table = memoryTable()
  const calls = []
  let entered
  let finish
  const admitted = new Promise(resolve => { entered = resolve })
  const latched = new Promise(resolve => { finish = resolve })
  const send = async request => { calls.push(request); entered(); await latched; return { accepted: true } }
  const find = async (sid, cardId) => sid === sessionId && cardId === id ? { card } : null
  const run = createSubmissions({ table, send, find })
  assert.deepEqual(await run({ ...args, action: 'status' }, signal), { status: 'ready' })
  assert.deepEqual(await run({ ...args, values: { tea: { qty: '<script>' } } }, signal), { status: 'invalid' })
  assert.deepEqual(await run({ ...args, sessionId: 'different' }, signal), { status: 'unavailable' })
  assert.equal(calls.length, 0)
  const first = run(args, signal)
  await admitted
  assert.deepEqual(await run(args, signal), { status: 'pending' })
  finish()
  assert.deepEqual(await first, { status: 'sent' })
  assert.deepEqual(await createSubmissions({ table, send, find })(args, signal), { status: 'sent' })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { sessionId, requestId: id, mode: 'queue', content: [{ type: 'text', text: 'Submitted table: "Order"\nSource: "DSH reply #25"\nRow "Tea" [tea]:\n- "Quantity" [qty]: 5' }] })
})

test('crash/response loss after reservation does not allow a restart to send again', async () => {
  const table = memoryTable()
  let sends = 0
  const send = async () => { sends++; throw new Error('disconnected') }
  let accepted = false
  const find = async () => ({ card, accepted })
  assert.deepEqual(await createSubmissions({ table, send, find })(args, signal), { status: 'pending' })
  assert.deepEqual(await createSubmissions({ table, send, find })(args, signal), { status: 'pending' })
  assert.equal(sends, 1)
  accepted = true
  assert.deepEqual(await createSubmissions({ table, send, find })({ ...args, action: 'status' }, signal), { status: 'sent' })
})

test('storage fails closed and no prompt is attempted', async () => {
  const table = { get() {}, async put() { throw new Error('storage unavailable') } }
  const run = createSubmissions({ table, find: async () => ({ card }), send: async () => assert.fail('called native prompt') })
  assert.deepEqual(await run(args, signal), { status: 'pending' })
})

test('a native acceptance remains definitive when saving the sent receipt fails', async () => {
  let reserved, count = 0
  const run = createSubmissions({
    table: { get: () => reserved, async put(_key, record) { if (reserved) throw Error('disk full'); reserved = record } },
    find: async () => ({ card }), send: async () => { count++; return { accepted: true } },
  })
  assert.deepEqual(await run(args, signal), { status: 'sent' })
  assert.deepEqual(await run(args, signal), { status: 'pending' })
  assert.equal(count, 1)
})

test('awaits the new projection registration handoff before exposing any submission route', async () => {
  let registered = false
  const initError = new Error('session data unavailable')
  await assert.rejects(apply({
    effect(fn) { fn() },
    storageDomain: { async open() { return { table: memoryTable, close() {} } } },
    sessionProjections: { register(def) {
      assert.equal(def.wire.summary, false)
      assert.ok(def.stateVersion > 1)
      return Object.assign(() => {}, { then(resolve, reject) { reject(initError) } })
    } },
    connection: { fetch: { register() { registered = true } } },
  }), initError)
  assert.equal(registered, false)
})

test('Host exact POST validates source and payload before native submission', async () => {
  const called = []
  let route
  let projection
  assert.equal(Config.meta.volatile, true)
  assert.deepEqual(Object.keys(Config.dict), [])
  const fiber = {}
  let autoSettings
  await apply({
    fiber,
    inject(services, run) {
      assert.deepEqual(services, ['settings'])
      run({ effect(fn) { fn() }, settings: { configure(policy, owner) { assert.equal(owner, fiber); autoSettings = policy.auto } } })
    },
    effect(fn) { fn() },
    storageDomain: { async open() { return { table: memoryTable, close() {} } } },
    sessionProjections: { register(def) { projection = def } },
    systemPrompt: { section() {} },
    connection: { fetch: { register(def) { route = def } } },
    sessionController: {
      async projections({ sessionId: sid }) { return sid === sessionId ? { kind: 'sequenced', values: { [projectionKey]: fold(message(25, 2, fence), close(2)).view } } : null },
      async prompt(req) { called.push(req); return { accepted: true } },
    },
  })
  assert.equal(autoSettings, false)
  assert.ok(projection.stateSchema.safeParse(fold(message(25, 2, fence), close(2))).success)
  assert.deepEqual(route.methods, ['POST'])
  const sendRaw = (body, origin = 'same-origin') => route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': origin, 'x-dsh-intelligent-ui': '1' }, body,
  }))
  const send = (payload, origin) => sendRaw(JSON.stringify(payload), origin)
  assert.equal((await send(args, 'cross-site')).status, 403)
  assert.equal((await send({ ...args, extra: 'script' })).status, 400)
  assert.equal((await sendRaw('{')).status, 400)
  assert.equal((await sendRaw(' '.repeat(240_001))).status, 400)
  assert.deepEqual(await (await send({ action: 'status', id, sessionId })).json(), { ok: true, value: { status: 'ready' } })
  assert.equal(called.length, 0)
  assert.deepEqual(await (await send(args)).json(), { ok: true, value: { status: 'sent' } })
  assert.deepEqual(await (await send(args)).json(), { ok: true, value: { status: 'sent' } })
  assert.equal(called.length, 1)
})
