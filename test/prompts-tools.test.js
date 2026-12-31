import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { readFileSync } from 'node:fs'
import { apply, applyToolPrompt } from 'dsh-polish/prompts'
import { describeSdk, installToolPresentation } from '../prompts/tool-presentation.js'
import { prefixSummary } from '../prompts/checkpoint.js'

const tools = Object.freeze(['first', 'middle', 'last'].map(name => Object.freeze({ name, description: name, parameters: {}, execute() {} })))
const overrides = { first: 'one', last: 'three', unavailable: 'not admitted' }
const agent = { ctx: { preset: 'review' }, session: { header: { agentPreset: 'standard' } } }

function host(t, value) {
  const listeners = {}, routes = {}, cleanup = []
  const ctx = {
    settings: { configure() {}, describe: () => [{ ns: 'dsh-polish:prompts', value }], async update(_, patch) { Object.assign(value, patch) } },
    agents: { list: () => [] }, agentPresets: { list: async () => [], composedPreset: ctx => ctx.preset },
    tools: { getAll: () => tools }, connection: { fetch: { register(spec) { routes[spec.path] = spec.fetch } } },
    systemPrompt: { variable(_, fn) { ctx.begin = fn }, tools(fn) { ctx.end = fn } },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') cleanup.push(stop) },
    on(key, fn, options) { const list = listeners[key] ??= []; options?.prepend ? list.unshift(fn) : list.push(fn); return () => {} },
  }
  apply(ctx, {})
  t.after(() => { while (cleanup.length) cleanup.pop()() })
  return { ctx, routes, listeners,
    assemble(assembly, context) {
      return listeners['system-prompt/assemble'].reduceRight((next, fn) => () => fn(assembly, context, next), () => assembly)()
    },
  }
}

test('non-adjacent edits retain the middle tool and do not mutate frozen definitions', () => {
  const copy = applyToolPrompt(tools, overrides, 'append')
  assert.deepEqual(copy.map(t => t.description), ['first\n\none', 'middle', 'last\n\nthree'])
  assert.equal(copy[1], tools[1]); assert.equal(copy[0].parameters, tools[0].parameters)
  assert.equal(copy[2].execute, tools[2].execute)
  assert.equal(applyToolPrompt(tools, { first: ' ', missing: 'x' }, 'replace'), tools)
})

test('live preset gates legacy tools, ToolStep and PTC; catalog lists raw scope union and releases leases', async t => {
  const value = { toolPromptModes: ['review'], toolPromptMode: 'replace', toolPrompts: overrides }
  const { ctx, routes, assemble } = host(t, value)
  const step = Object.freeze({ agent, declarations: tools })
  const context = { agent, scope: agent, toolStep: step }
  ctx.begin(context)
  assert.deepEqual(context.toolStep.declarations.map(t => t.description), ['one', 'middle', 'three'])
  assert.deepEqual(ctx.end(context), { schemas: [] }); assert.equal(context.toolStep, step)
  const sdk = 'interface ToolArgsMap {\n  /** old */\n  first: {};\n}'
  const assembly = { sections: [{ name: 'tools:sdk', text: sdk }, { name: 'identity', text: sdk }], tools }
  const result = await assemble(assembly, context)
  assert.equal(result.tools[0].description, 'one'); assert.equal(result.sections[0].text, sdk.replace('old', 'one'))
  assert.equal(result.sections[1], assembly.sections[1])
  for (const modes of [['standard'], []]) {
    value.toolPromptModes = modes
    ctx.begin(context); assert.equal(context.toolStep, step)
    assert.equal(await assemble(assembly, context), assembly)
  }
  let released = 0
  ctx.agentPresets.list = async () => [{ id: 'review' }]
  ctx.agentPresets.acquireScope = async id => ({ key: id, async [Symbol.asyncDispose]() { released++ } })
  ctx.tools.getAll = scope => scope ? [tools[1], { name: 'conditional', description: 'conditional' }] : tools
  const data = await (await routes['/api/dshp/prompts/tools']()).json()
  assert.deepEqual(data.tools.map(tool => tool.description), ['conditional', 'first', 'last', 'middle'])
  assert.equal(released, 1)
  ctx.tools.getAll = scope => scope ? [{ name: 'run_code' }] : []
  ctx.tools.getRegistration = (name, scope) => scope === 'review' && name === 'last' ? tools[2] : undefined
  const ptc = await (await routes['/api/dshp/prompts/tools']()).json()
  assert.deepEqual(ptc.tools.map(tool => tool.name), ['last', 'run_code'])
  assert.equal(released, 2)
})

test('ResolvedToolSet keeps admission, isolates nested contexts and recovers after provider throws', async () => {
  let begin, end
  const original = new Map(tools.slice(1).map(t => [t.name, t]))
  const toolSet = Object.freeze({ view: () => original })
  installToolPresentation({ systemPrompt: { variable(_, fn) { begin = fn }, tools(fn) { end = fn } } }, () => ({ overrides, mode: 'replace' }))
  const a = { agent, scope: agent, toolSet }, b = { ...a }
  begin(a); begin(b)
  assert.equal(a.toolSet.view(agent).has('first'), false); assert.equal(a.toolSet.view(agent).get('last').description, 'three')
  assert.equal(a.toolSet.view({}), original); assert.equal(original.get('last'), tools[2])
  end(b); assert.equal(b.toolSet, toolSet); assert.notEqual(a.toolSet, toolSet)
  await Promise.resolve() // a provider threw before the restore provider
  assert.equal(a.toolSet, toolSet)
  assert.doesNotThrow(() => begin(Object.freeze({ ...a })))
})

test('SDK edits target only emitted tool descriptions, not types, parameters or outputs', () => {
  const policy = { mode: 'replace', overrides: { first: 'new\n*/ "ok"', absent: 'not emitted' } }
  const ts = 'interface ToolArgsMap {\n  /** old */\n  first: {\n    /** old */\n    first: string;\n  };\n}\ninterface ToolOutputMap {\n  first: string;\n}'
  assert.equal(describeSdk(ts, policy), ts.replace('old', 'new *\\/ "ok"'))
  const py = 'class Tools(Protocol):\n    async def first(self, args: A) -> B:\n        """old"""\ntools: Tools'
  assert.equal(describeSdk(py, policy), py.replace('old', 'new */ \\"ok\\"'))
  const md = 'Available `run_code` tool `first`:\n\nold\n```ts\ntools.first: (args: A) => B\n```'
  assert.equal(describeSdk(md, policy), md.replace('old', 'new */ "ok"'))
  assert.equal(describeSdk('Available `run_code` tool `first`:\n\nold', policy), 'Available `run_code` tool `first`:\n\nold')
})

async function* chunks() {
  yield { type: 'reasoning-delta', index: 0, text: 'not summary' }
  yield { type: 'text-delta', index: 1, text: 'A' }
  yield { type: 'text-delta', index: 1, text: 'B' }
  yield { type: 'block-end', index: 1, block: { type: 'text', text: 'AB' } }
  yield { type: 'block-end', index: 2, block: { type: 'text', text: 'C' } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

test('both checkpoint directives support concurrent custom instruction and summary prefix; skip history, chunks and ordinary calls', async t => {
  const value = { contextEmbedding: { compaction: { mode: 'custom', template: '{{model}}:{{turns}}' }, checkpoint: { mode: 'custom', template: 'Intro' } } }
  const { listeners } = host(t, value)
  const [stream] = listeners['llm/stream']
  const old = 'You are now acting as a compaction engine for this AI coding assistant.'
  const current = 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff.'
  const history = Object.freeze({ role: 'user', content: [{ type: 'text', text: 'private' }] })
  for (const text of [old, current]) {
    const final = Object.freeze({ role: 'user', content: [{ type: 'text', text }] })
    const messages = Object.freeze([history, final])
    const options = { messages, purpose: 'compaction', model: 'M' }
    const result = await Array.fromAsync(stream(options, () => {
      assert.equal(options.messages.at(-1).content[0].text, 'M:1'); return chunks()
    }))
    assert.equal(options.messages[0], history); assert.equal(messages[1].content[0].text, text)
    const expected = await Array.fromAsync(chunks())
    expected[1].text = 'Intro\n\nA'; expected[3].block.text = 'Intro\n\nAB'
    assert.deepEqual(result, expected)
    for (const purpose of ['compaction-chunk', 'other']) {
      const original = chunks()
      assert.equal(stream(Object.freeze({ messages, purpose }), () => original), original)
    }
  }
  const original = chunks()
  assert.equal(stream({ purpose: 'compaction', messages: [history] }, () => original), original)
  const empty = [{ type: 'block-end', index: 0, block: { type: 'text', text: ' ' } }, { type: 'finish', reason: { kind: 'error' } }]
  assert.deepEqual(await Array.fromAsync(prefixSummary(empty, 'Intro')), empty)
})

test('client locale follows active, including live updates and legacy names', () => {
  const api = runInNewContext(readFileSync(new URL('../src/client/shared/i18n.js', import.meta.url), 'utf8') + '\n({apply:dshI18nApplySnapshot, lang:()=>dshI18nLang})')
  api.apply({ active: 'en-US', locale: 'zh' }); assert.equal(api.lang(), 'en')
  api.apply({ active: 'zh-CN' }); assert.equal(api.lang(), 'zh')
  api.apply({ language: 'en' }); assert.equal(api.lang(), 'en')
})
