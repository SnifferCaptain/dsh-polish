import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { registerHooks } from 'node:module'
import { apply as keepEffort } from '../keep-effort/index.js'
import { apply as guard } from '../workspace-guard/index.js'
import { apply as repair } from '../ptc-log-repair/index.js'
import { apply as defaults } from '../better-model-config/index.js'
import { apply as shell } from '../shell-local/index.js'
import { apply as compact } from '../compact-model/index.js'
import { applyPressureGuard } from '../compact-model/pressure-guard.js'

// The published package has optional DSH peers. Use its actual Host modules with
// only the peer boundary mocked, never a live model or a real profile directory.
const llm = `
  export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED'
  export const createSystemMessage = text => ({ role: 'system', content: [{ type: 'text', text }] })
  export const createUserMessage = input => ({ ...input, role: 'user' })
  export class BlockAssembler {
    push(chunk) { this.text = chunk.text }
    blocks() { return [{ type: 'text', text: this.text }] }
    finish = { kind: 'stop' }
  }`
const hooks = registerHooks({ resolve(name, context, next) {
  if (name === '@deepseek-ai/dsh-llm') return { url: 'data:text/javascript,' + encodeURIComponent(llm), shortCircuit: true }
  if (name === '@deepseek-ai/dsh-home-paths') return { url: 'data:text/javascript,export default undefined', shortCircuit: true }
  return next(name, context)
} })
const { apply: slim } = await import('../session-slim/index.js')
test.after(() => hooks.deregister())

function host(services = {}) {
  const handlers = {}, routes = {}, disposers = []
  const ctx = {
    handlers, routes, logger: { info() {}, warn() {}, error() {} },
    on(name, fn) { handlers[name] = fn; return () => delete handlers[name] },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    get(key) { return ctx[key] }, inject(_, fn) { return fn(ctx) },
    interval() { return () => {} }, dispose() { for (const d of disposers.reverse()) d() },
    connection: { fetch: { register(route) { routes[route.path] = route; return () => delete routes[route.path] } } },
    settings: { describe: () => [], configure() {}, update: async () => {} },
    ...services,
  }
  return ctx
}

const route = { provider: 'p', model: 'new' }
function effortAgent() {
  const writes = []
  const session = { id: 's', requestHeader: () => ({ config: { provider: 'p', model: 'old' } }) }
  const agent = { id: 's', session, status: 'idle', model: { current: () => route, select: x => writes.push(x) } }
  const ctx = host({ agents: { get: () => agent }, llm: { resolveCallConfig: async x => x } })
  keepEffort(ctx, { effortRecords: { s: { 'p/new': 'high' } } })
  return { agent, ctx, writes }
}

test('0.2.1 legacy request waterfall can still restore an effort', async () => {
  const { agent, ctx } = effortAgent()
  delete agent.model
  const cfg = await ctx.handlers['agent/request']({ agent, step: 1 }, async () => route)
  assert.deepEqual(cfg, { ...route, reasoningEffort: 'high' })
  ctx.dispose()
})

test('0.2.2+ uses idle model.select, never rewrites the pinned step selection', async () => {
  const { agent, ctx, writes } = effortAgent()
  ctx.handlers['session/event'](agent.session, { type: 'model/selection' })
  await tick()
  assert.deepEqual(writes, [{ ...route, reasoningEffort: 'high' }])
  agent.status = 'running'
  const fixed = Object.freeze({ ...route })
  assert.equal(await ctx.handlers['agent/request']({ agent, step: 1 }, async () => fixed), fixed)
  ctx.handlers['session/event'](agent.session, { type: 'model/selection' })
  await tick()
  assert.equal(writes.length, 1)
  ctx.dispose()
})

test('asynchronous validation cannot overwrite a later choice, running step or unload', async () => {
  for (const action of ['change', 'run', 'unload']) {
    const { agent, ctx, writes } = effortAgent()
    ctx.handlers['agent/created']({ agent })
    if (action === 'change') agent.model.current = () => ({ ...route, reasoningEffort: 'low' })
    if (action === 'run') agent.status = 'running'
    if (action === 'unload') ctx.dispose()
    await tick()
    assert.equal(writes.length, 0)
    if (action !== 'unload') ctx.dispose()
  }
})

test('pressure and both generations of overflow events forward the live agent, not a fake agent', async () => {
  const calls = []
  const agent = { id: 's', model: { current: () => route }, session: {
    id: 's', surface: { replaceGeneration: 0, nodes: [] }, requestHeader: () => ({ config: route }), requestContext: () => ({ contextWindow: 100 }),
  } }
  const ctx = host({ tokenMeter: { measure: () => ({ totalTokens: 90 }) }, compaction: { compactIfNeeded: async (...args) => calls.push(args) } })
  applyPressureGuard(ctx, { enabled: true })
  const failure = { code: 'CONTEXT_WINDOW_EXCEEDED' }
  const next = async () => 'downstream'
  for (const [event, data] of [['pre-step', { step: 1, turn: 1 }], ['request-error', { failure }], ['request-finish', { reason: { kind: 'error', failure } }], ['request-finish', { reason: { kind: 'stop' } }]]) {
    assert.equal(await ctx.handlers['agent/' + event]({ agent, ...data }, next), 'downstream')
  }
  assert.deepEqual(calls.map(x => x[1]), ['pressure', 'context-overflow', 'context-overflow'])
  assert.ok(calls.every(x => x[0] === agent))
  await assert.rejects(ctx.handlers['agent/pre-step']({ agent, step: 1, turn: 1 }, async () => { throw Error('downstream') }), /downstream/)
})

test('compaction uses the authoritative AgentModel and honors an open step', () => {
  const events = [{ type: 'model/selection', data: { provider: 'p', model: 'stale' } }]
  const session = { id: 's', snapshotEvents: () => events }
  const ctx = host({ sessions: { get: () => session }, agents: { get: () => ({ session, model: { current: () => route } }) }, dshHomePath: () => './test/nonexistent-profile/no-diag' })
  compact(ctx, {})
  const run = () => {
    const options = { sessionId: 's', purpose: 'compaction', provider: 'p', model: 'base' }
    ctx.handlers['llm/stream'](options, () => 1)
    return options.model
  }
  assert.equal(run(), 'new')
  events.push({ type: 'step/start' })
  assert.equal(run(), 'base')
  ctx.dispose()
})

test('workspace reconciliation skips ambiguous and already owned sessions; handles old registry', async () => {
  for (const modern of [false, true]) {
    const attached = []
    const workspace = { sessionIds: ['existing'], attachSession: async id => { attached.push(id) } }
    const registry = { list: () => [workspace], resolveByPath: async () => workspace }
    if (modern) Object.assign(registry, {
      resolveBySession: id => id === 'owned' ? workspace : undefined,
      findByMainDirectory: async cwd => cwd === 'ambiguous' ? [workspace, {}] : [workspace],
    })
    const rows = ['existing', 'owned', 'ambiguous', 'missing'].map(id => ({ header: { id, cwd: id } }))
    const ctx = host({ workspaceRegistry: registry, sessionPersistence: { list: async () => rows }, timer: { interval: () => () => {}, timeout: () => () => {} } })
    guard(ctx, {})
    ctx.handlers['session/created']({ id: 's' })
    await tick()
    assert.deepEqual(attached, modern ? ['missing'] : ['owned', 'ambiguous', 'missing'])
    ctx.dispose()
  }
})

test('PTC repair ignores unsupported artifacts and restores only its own wrapper', async () => {
  const error = Object.assign(new Error('PTC dispatch repeats subCallId (raw log: /data/session.sqlite)'), { name: 'SessionPersistenceCorruptionError' })
  const proto = { async open() { throw error } }
  const target = Object.create(proto)
  const ctx = host({ sessionPersistence: target })
  repair(ctx)
  try { await assert.rejects(target.open('s', 'read'), e => e === error) } finally { ctx.dispose() }
  assert.equal(Object.hasOwn(target, 'open'), false)
  const ctx2 = host({ sessionPersistence: target })
  repair(ctx2)
  const later = async () => 'later'
  target.open = later
  ctx2.dispose()
  assert.equal(target.open, later)
})

test('better-model-config reference is a buffered read-only route and returns a catalog', async () => {
  const ctx = host()
  defaults(ctx)
  const endpoint = ctx.routes['/api/dshp/better-model-config/reference']
  assert.deepEqual(endpoint.methods, ['GET'])
  assert.equal(endpoint.requestBody, 'buffered')
  const result = await (await endpoint.fetch()).json()
  assert.equal(result.ok, true)
  assert.ok(result.count > 0)
  ctx.dispose()
  assert.deepEqual(ctx.routes, {})
})

test('shell-local: cleanup supports the Cordis function disposer without changing disabled execution', () => {
  let disposed = 0
  const executor = { sandboxMode: 'workspace-write', execute() {} }
  const original = executor.execute
  const ctx = host({ shell: executor, interval: () => () => { disposed++ } })
  shell(ctx)
  ctx.dispose()
  assert.equal(disposed, 1)
  assert.equal(executor.execute, original)
})

for (const generation of ['legacy', 'data', 'failure']) test('session-slim: controller projections and seed ownership (' + generation + ')', async t => {
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = './test/nonexistent-profile'
  t.after(() => { if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before })
  const calls = []
  let created
  const item = { sessionId: 'old', cwd: '/workspace', projections: { kind: 'cached', asOfSeq: 99, values: {
    title: 'Example', agentPreset: 'custom', modelSelection: { lastUsed: route },
  } } }
  const rows = [item]
  const agent = { id: 'old', ctx: {} }
  const agents = {
    list: () => [], get: id => id === 'old' ? agent : id === created ? { id } : undefined,
    async create(args) { calls.push('legacy'); return publish(args.sessionId, args.meta, args, args) },
  }
  async function publish(id, meta, seed, start) {
    assert.equal(meta.agentPreset, 'custom')
    assert.equal(meta.isSeeded, true)
    assert.equal(seed.inheritedEventCount, seed.seed.length)
    assert.equal(seed.seed[2].type, 'system/message')
    assert.equal(seed.seed[3].type, 'user/message')
    assert.deepEqual(start.agentOptions, route)
    await start.setup({})
    created = id
    rows.push({ sessionId: id, blank: false })
    return { dispose() {} }
  }
  if (generation !== 'legacy') agents.createFromData = async (data, options) => {
    calls.push('createFromData')
    if (generation === 'failure') throw Error('writer failed')
    assert.equal(options.mode, 'create')
    return publish(data.id, data.meta, data.seed, options)
  }
  const workspace = { attachSession: async () => calls.push('attach') }
  const ctx = host({
    agents, sessions: { list: () => [] }, tools: { getAll: () => [{ name: 'read' }] },
    sessionController: { list: async () => ({ items: rows }), selectModel: async () => calls.push('select'), rename: async ({sessionId}) => calls.push(sessionId === 'old' ? 'renameOld' : 'renameNew') },
    agentPresets: { mount: async (_, name) => calls.push('mount:' + name) },
    workspaceRegistry: { resolveBySession: () => workspace, resolveByPath: async () => { throw Error('wrong workspace') }, archiveSession: async () => calls.push('archive') },
    sessionData: { create: async (id, meta, seed) => { calls.push('data'); return { id, meta, seed } } },
    sessionProjections: { getProjectionsFromCache: () => ({ values: { contextPressure: { projectedTokens: 51, contextWindow: 1024 } } }) },
    sessionQuery: { listSessions: async () => [{ header: { id: 'old', cwd: '/workspace', agentPreset: 'stale' } }], readSurface: async () => ({ events: [
      { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'system' }] } } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'request' }] } },
    ] }) },
    waterfall: async () => [],
    llm: { resolveCallConfig: async x => x, async *stream() { yield { text: 'summary '.repeat(50) } } },
  })
  slim(ctx, {})
  t.after(() => ctx.dispose())
  const call = async (name, body) => (await ctx.routes['/api/dshp/session-slim/' + name].fetch({ json: async () => body })).json()
  const [row] = (await call('state')).rows
  assert.equal(row.live, false)
  assert.equal(row.events, 100)
  assert.equal(row.agentPreset, 'custom')
  assert.equal(row.ctxTokens, 51)
  await call('slim', { ids: ['old'] })
  await tick()
  const { current } = await call('state')
  if (current?.handoff) await call('handoff', current)
  if (current) await delay(70)
  const [job] = (await call('state')).done
  if (generation === 'failure') {
    assert.equal(job.phase, 'failed')
    assert.deepEqual(calls, ['data', 'createFromData'])
  } else {
    assert.equal(job.phase, 'done', job.error)
    assert.deepEqual(calls, [...(generation === 'legacy' ? ['legacy'] : ['data', 'createFromData']), 'mount:custom', 'attach', 'select', 'renameNew', 'renameOld', 'archive'])
    assert.equal(job.detail.toolCountAfter, 1)
  }
})
