import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, apply } from 'dsh-polish/prompts'

const NS = 'dsh-polish:prompts'
const PERSONA = 'deployment:persona-prefix'
const CUSTOM = 'dsh-polish:custom-prompt'
const tick = () => new Promise(resolve => queueMicrotask(resolve))

// Reproduce the DSH ordering that matters for #2: evaluate section texts BEFORE
// entering the waterfall, then restore the captured complete section afterwards.
function host(t, { preset = 'mine', active = 'replace', registry = {}, rows = [{ id: preset }] } = {}) {
  const value = {
    activeByPreset: { [preset]: active },
    custom: [
      { id: 'replace', mode: 'replace', content: 'Only {{model}}' },
      { id: 'append', mode: 'append', content: 'Extra' },
    ],
  }
  const routes = new Map(), handlers = new Map(), sections = new Map(), contexts = new Map()
  const disposers = [], leases = [], released = []
  let suppressed = false, registrations = 0
  const agent = {
    id: 'a', session: { header: { agentPreset: 'standard' }, selected: preset },
    model: { current: () => ({ model: 'current', provider: 'provider' }) },
    ctx: { preset, systemPrompt: {
      section(section) {
        assert(!sections.has(section.name))
        registrations++
        sections.set(section.name, section)
        return () => sections.delete(section.name)
      },
      context(section) { contexts.set(section.name, section); return () => contexts.delete(section.name) },
      getContextOrder: () => 0,
    } },
  }
  const live = [agent]
  const defaults = new Map()
  function definitions(id) {
    return defaults.get(id) || [{ name: 'identity', text: 'DSH' }, { name: PERSONA, text: `Default ${id}` }]
  }
  const ctx = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set())
      const set = handlers.get(event)
      set.add(handler)
      return () => set.delete(handler)
    },
    effect(start) { const stop = start(); if (typeof stop === 'function') disposers.push(stop); return stop },
    connection: { fetch: { register(spec) { routes.set(spec.path, spec.fetch) } } },
    settings: {
      configure() {},
      describe: () => [{ ns: NS, value }],
      async update(ns, patch) { Object.assign(value, patch); emit('settings/document-updated', ns, 1) },
    },
    agents: { list: () => live, get: id => live.find(a => a.id === id) },
    agentPresets: {
      list: async () => rows,
      composedPreset: owner => owner.preset,
      presetForSession: session => session.selected,
      async acquireScope(id) {
        leases.push(id)
        return { key: { id }, async [Symbol.asyncDispose]() { released.push(id) } }
      },
      ...registry,
    },
    tools: {},
    systemPrompt: {
      suppressRuntimeContext() { suppressed = true; return () => { suppressed = false } },
      async assemble(context) {
        const isAgent = context.scope === agent
        const id = isAgent ? agent.ctx.preset || agent.session.selected : context.scope.id
        const byName = new Map(definitions(id).map(s => [s.name, s]))
        if (isAgent) for (const [name, s] of sections) byName.set(name, s)
        const rendered = [...byName.values()].map(s => ({ ...s, text: typeof s.text === 'function' ? s.text(context) : s.text }))
        const complete = rendered.filter(s => s.complete)
        assert(complete.length <= 1)
        const presentation = { sections: rendered, contexts: [], variables: {} }
        const chain = [...handlers.get('system-prompt/assemble')].reduceRight(
          (next, listener) => () => listener(presentation, context, next), async () => presentation,
        )
        const result = await chain()
        return { ...result, sections: complete.length ? complete : result.sections }
      },
    },
  }
  function emit(event, ...args) { return Promise.all([...(handlers.get(event) || [])].map(fn => fn(...args))) }
  function dispose() { while (disposers.length) disposers.pop()() }
  apply(ctx, {})
  t.after(dispose)
  return {
    agent, value, live, rows, defaults, sections, contexts, leases, released, emit, dispose,
    registrations: () => registrations, suppressed: () => suppressed,
    async save(patch) { await ctx.settings.update(NS, patch); await tick() },
    async route(name, data) { return (await routes.get('/api/dshp/prompts/' + name)({ json: async () => data })).json() },
    async render() {
      const a = await ctx.systemPrompt.assemble({ scope: agent, agent, modelSelection: agent.model.current() })
      return a.sections.map(s => s.text).join('\n\n')
    },
  }
}

test('absent toolPromptModes includes future presets; explicit empty selection stays empty', () => {
  assert.equal(Config({}).toolPromptModes.get(), undefined)
  assert.deepEqual(Config({ toolPromptModes: [] }).toolPromptModes.get(), [])
})

test('settings changes rebind live sections; edits reuse registrations and stale complete cannot go blank', async t => {
  const h = host(t)
  await h.route('builtins')
  assert.equal(await h.render(), 'Only current')
  const old = h.sections.get(PERSONA)
  const count = h.registrations()
  h.value.custom[0].content = 'Edited {{provider}}'
  await h.save({ custom: h.value.custom })
  assert.equal(h.registrations(), count)
  assert.equal(await h.render(), 'Edited provider')
  await h.save({ activeByPreset: { mine: 'append' } })
  assert.equal(old.text({ modelSelection: h.agent.model.current() }), 'Edited provider')
  assert.deepEqual([...h.sections.keys()], [CUSTOM])
  assert.equal(await h.render(), 'DSH\n\nDefault mine\n\nExtra')
  h.value.custom[1].mode = 'replace'
  await h.save({ custom: h.value.custom })
  assert.equal(await h.render(), 'Extra')
  await h.save({ activeByPreset: { mine: 'builtin:mine' } })
  assert.equal(h.sections.size, 0)
  assert.equal(await h.render(), 'DSH\n\nDefault mine')
  await h.save({ activeByPreset: { mine: 'replace' } })
  await h.save({ custom: [] })
  assert.equal(h.sections.size, 0)
})

test('GET builtins refreshes the roster and skips broken presets without disturbing other scopes', async t => {
  const rows = [{ id: 'mine', name: 'Dev', isDefault: true }, { id: 'broken', broken: 'invalid' }]
  const h = host(t, { registry: { remoteExportList: async () => ({ presets: rows }) } })
  const first = await h.route('builtins')
  assert.deepEqual(first.presets, rows)
  assert.deepEqual(first.builtins.map(b => b.mode), ['mine', 'broken'])
  assert.equal(first.builtins[0].text, 'DSH\n\nDefault mine')
  assert(!h.leases.includes('broken'))
  rows.splice(0, 2, { id: 'new' })
  const second = await h.route('builtins')
  assert.deepEqual(second.presets, rows)
  assert.deepEqual(second.builtins.map(b => b.id), ['builtin:new'])
  assert.deepEqual(h.leases.sort(), h.released.sort())
  assert.equal(h.value.previewByPreset, undefined)
})

test('late metadata re-plans complete persona append, preserves the default, excludes custom text from probe', async t => {
  const h = host(t, { active: 'append' })
  h.defaults.set('mine', [{ name: PERSONA, text: 'Original', complete: true }])
  const { builtins } = await h.route('builtins')
  assert.equal(builtins[0].complete, true)
  assert.equal(await h.render(), 'Original\n\nExtra')
  const result = await h.route('probe', { preset: 'mine' })
  assert.equal(result.source, 'agent-scope')
  assert.equal(result.defaultText, 'Original')
  assert.equal(result.effective, 'Original\n\nExtra')
  assert.equal(h.value.previewByPreset.mine.defaultText, 'Original')
})

test('concurrent roster readers share the same scope leases, with a document fallback on failure', async t => {
  let attempts = 0
  const h = host(t, { active: 'append', registry: {
    async acquireScope() { attempts++; throw new Error('scope unavailable') },
    async readDocument() {
      return { content: "- name: '@deepseek-ai/dsh-persona'\n  config:\n    prefix: Local fallback\n    complete: true" }
    },
  } })
  const [a, b] = await Promise.all([h.route('builtins'), h.route('builtins')])
  assert.deepEqual(a, b)
  assert.equal(attempts, 1)
  assert.equal(a.builtins[0].source, 'persona')
  assert.equal(a.builtins[0].complete, true)
  assert.equal(await h.render(), 'Local fallback\n\nExtra')
})

test('0.4 registry-backed PTC is recognized before a custom preset has a cached preview', async t => {
  const h = host(t, { registry: { inspectCompositions: owner => [{ id: owner.preset, modules: [{ moduleName: '@deepseek-ai/dsh-tool-registry-ptc' }] }] } })
  assert.equal(h.sections.get(CUSTOM).complete, false)
  assert.equal(h.sections.has(PERSONA), false)
})

test('nonstandard PTC keeps SDK and protocol when a probe has empty tool section texts', async t => {
  const h = host(t, { preset: 'custom-ptc' })
  h.defaults.set('custom-ptc', [
    { name: 'identity', text: 'DSH' }, { name: PERSONA, text: 'persona' },
    { name: 'tools:ptc-only', text: ctx => ctx.agent ? 'Rule' : '' },
    { name: 'tools:sdk', text: ctx => ctx.agent ? 'SDK' : '' },
  ])
  await h.route('builtins')
  assert.equal(h.sections.get(CUSTOM).complete, false)
  const text = await h.render()
  for (const part of ['Only current', 'Rule', 'SDK']) assert(text.includes(part))
  assert(!text.includes('DSH'))
  assert.equal(h.value.previewByPreset['custom-ptc'].effective, 'Only current\n\nRule')
})

test('live composition wins over session projection and old header; identical previews get distinct buckets', async t => {
  const h = host(t, { active: 'builtin:mine', rows: [{ id: 'mine' }, { id: 'other' }] })
  for (const row of h.rows) h.defaults.set(row.id, [{ name: 'identity', text: 'same' }])
  await h.route('builtins')
  h.agent.session.selected = 'other'
  await h.render()
  assert.equal(h.value.previewByPreset.mine.effective, 'same')
  h.agent.ctx.preset = undefined
  await h.emit('agent-preset/selected', h.agent.id, 'other')
  await h.render()
  assert.equal(h.value.previewByPreset.other.effective, 'same')
  assert.equal(h.value.previewByPreset.standard, undefined)
})

test('context settings take effect before the next assembly and unload releases registrations', async t => {
  const h = host(t)
  await h.route('builtins')
  await h.save({ contextEmbedding: { runtimeContext: { enabled: false } } })
  assert.equal(h.suppressed(), true)
  await h.save({ contextEmbedding: { runtimeContext: { enabled: true, sections: { 'app:web-surface': { mode: 'off' } } } } })
  assert.equal(h.suppressed(), false)
  assert(h.contexts.has('app:web-surface'))
  h.emit('settings/document-updated', NS, 5)
  h.dispose()
  await tick()
  assert.equal(h.sections.size, 0)
  assert.equal(h.contexts.size, 0)
})
