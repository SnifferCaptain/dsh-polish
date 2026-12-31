import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

// Load the same concatenated scopes as the client build. Expose just the
// private fetch paths to avoid a browser, generated bundle, or npm fixtures.
const source = ['shared/constants', 'thinking-renderer/engine', 'thinking-depth/shared',
  'composer-history/composer-history', 'notify/notify', 'session-slim/session-slim']
  .map(name => readFileSync(new URL(`../src/client/${name}.js`, import.meta.url), 'utf8'))
  .join('\n')
  .replace('publish: publish,', 'loadHistory, refreshTail, fetchOlder, publish: publish,')
  .replace('return { start: start, stop: stop, setConfig: setConfig }', 'return { refreshTimes }')

function client(extra = {}) {
  const context = { t: key => key, ...extra }
  runInNewContext(source, context)
  return context
}

const ok = value => ({ ok: true, value })
const failure = { ok: false, error: { code: 'gateway/internal', message: 'read failed' } }
const record = (seq, type, data, time) => ({ type: 'event', event: { seq, type, data, time } })
const user = seq => record(seq, 'user/message', { source: { kind: 'user' }, content: [{ text: `prompt ${seq}` }] })
const reasoning = { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }] }
const catalog = {
  default: { provider: 'p', model: 'm', reasoningEffort: 'high' },
  groups: [{ id: 'p', name: 'Provider', models: [{ id: 'm', name: 'Model', reasoning }] }],
  routableProviders: ['p'], failures: [],
}

// [npm release, available session methods, catalog namespace]
for (const [version, methods, namespace] of [
  ['0.2.1-rc.5', ['page'], 'session'],
  ['0.2.2-rc.5', ['page', 'events'], 'session'],
  ['0.3.0-rc.5', ['page', 'events'], 'models'],
  ['0.4.0-rc.2', ['events'], 'models'],
]) {
  test(`${version}: initial, deep and tail history preserve the event cut`, async () => {
    const history = client().createComposerHistory()
    let cut = 5
    const calls = []
    const session = { projections: async () => ok({ kind: 'sequenced', asOfSeq: cut, values: {} }) }
    for (const method of methods) {
      session[method] = async function ({ address, throughSeq, beforeSeq, maxMessages }) {
        assert.equal(this, session)
        assert.equal(address.kind, 'session')
        assert.equal(address.sessionId, 's')
        assert.ok(maxMessages > 0)
        calls.push([method, throughSeq, beforeSeq])
        const records = beforeSeq === 3 ? [user(1)] : [user(3), user(5), user(7)].filter(r => r.event.seq <= throughSeq)
        return ok({ records, hasMore: beforeSeq === undefined, ...(method === 'events' && { cursor: throughSeq }) })
      }
    }
    const list = await history.loadHistory('s', session)
    assert.deepEqual([...list], ['prompt 5', 'prompt 3'])
    assert.equal(await history.fetchOlder('s', session), 1)
    cut = 7
    assert.equal(await history.refreshTail('s', session), 1)
    assert.deepEqual([...list], ['prompt 7', 'prompt 5', 'prompt 3', 'prompt 1'])
    const preferred = methods.at(-1)
    assert.deepEqual(calls, [[preferred, 5, undefined], [preferred, 5, 3], [preferred, 7, undefined]])
  })

  test(`${version}: depth and slim use ${namespace} catalog; selection stays on session`, async () => {
    const effects = [], updates = []
    const React = {
      useState: value => [value, next => updates.push(next)], useRef: current => ({ current }),
      useEffect: fn => effects.push(fn), createElement: () => null,
    }
    const api = client({ React })
    let selection
    const remote = { session: { selectModel: async request => { selection = request; return ok({ selected: request }) } } }
    if (namespace === 'session') remote.session.modelCatalog = async () => ok(catalog)
    else remote.models = { catalog: async () => ok(catalog) }
    const bridge = api.createModelBridge({ remote }, 's')
    assert.equal(await bridge.load(), true)
    assert.equal(bridge.store.get().routes[0].reasoning, reasoning)
    assert.deepEqual({ ...bridge.store.get().defaultSelection }, catalog.default)
    assert.equal(await bridge.select('p', 'm', 'high'), true)
    assert.deepEqual({ ...selection }, { sessionId: 's', ...catalog.default })
    api.makeSessionSlimSettingsPage({ remote })()
    effects[0]() // only the catalog effect, no HTTP polling
    await setImmediate()
    assert.ok(updates.includes(catalog))
  })
}

test('failed reads do not poison history, silently fall back, or cache a migration hint', async () => {
  const api = client()
  const history = api.createComposerHistory()
  let legacy = 0
  const session = {
    projections: () => ok({ kind: 'migration-required', values: {} }),
    events: () => failure, page: () => { legacy++; return ok({ records: [] }) },
  }
  assert.deepEqual([...await history.loadHistory('s', session)], [])
  session.projections = () => ok({ asOfSeq: 0 })
  assert.deepEqual([...await history.loadHistory('s', session)], [])
  session.events = () => ok({ cursor: 0, records: [user(0)], hasMore: false })
  assert.deepEqual([...await history.loadHistory('s', session)], ['prompt 0'])
  const bridge = api.createModelBridge({ remote: {
    models: { catalog: () => failure }, session: { modelCatalog: () => { legacy++; return ok(catalog) } },
  } }, 's')
  assert.equal(await bridge.load(), false)
  assert.equal(bridge.store.get().error, 'read failed')
  assert.equal(legacy, 0)
})

test('events-only notify retries the same cut, ignores baseline; renderer finds latest step', async () => {
  let poll, cut = 0, tries = 0
  const session = {
    projections: () => ok({ kind: 'sequenced', asOfSeq: cut, values: {} }),
    events: ({ throughSeq }) => ++tries === 1 ? failure : ok({ cursor: throughSeq, hasMore: false, records: [
      record(0, 'approval/asked'), record(1, 'step/start', {}, 100), record(2, 'step/start', {}, 300),
      record(3, 'turn/end', { reason: { kind: 'completed' } }),
    ] }),
  }
  const api = client({ sessionRegistryGet: () => ({ sessionId: 's', session }),
    window: { setInterval(fn) { poll = fn; return 1 }, clearInterval() {} } })
  const notify = api.createNotify()
  notify.setConfig({ completeSound: true })
  notify.start()
  await setImmediate()
  assert.equal(tries, 0)
  cut = 3
  poll()
  await setImmediate()
  assert.equal(api.notifyStatsStore.get().error, 'read failed')
  poll()
  await setImmediate()
  assert.ok(api.notifyStatsStore.get().lastComplete)
  assert.equal(api.notifyStatsStore.get().lastAttention, '')
  notify.stop()
  const state = {}
  api.createEngine().refreshTimes(state)
  await setImmediate()
  assert.equal(state.eventStart, 300)
  assert.equal(state.refreshing, false)
})
