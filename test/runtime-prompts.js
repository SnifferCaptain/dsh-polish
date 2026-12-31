// Optional integration check. Each argument is an isolated npm prefix containing
// the matching Cordis, dsh-tools, dsh-system-prompt, dsh-llm and PTC packages.
// No profile, model, live session, tool invocation or network access is needed.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { apply } from 'dsh-polish/prompts'
import { describeTools } from '../prompts/tool-presentation.js'

async function check(prefix) {
  const dir = resolve(prefix, 'node_modules/@deepseek-ai')
  const version = name => JSON.parse(readFileSync(resolve(dir, name, 'package.json'), 'utf8')).version
  const load = (pkg, file = 'index') => import(pathToFileURL(resolve(dir, pkg, 'lib', file + '.js')))
  const release = version('dsh-tools')
  assert.equal(version('dsh-system-prompt'), release)
  const { Context } = await load('cordis')
  const { default: Prompt } = await load('dsh-system-prompt')
  const { default: Tools, projectToolSchema } = await load('dsh-tools')
  const { BlockAssembler } = await load('dsh-llm')
  const legacy = release.startsWith('0.2.1-')
  const roots = !legacy && !release.startsWith('0.2.2-')
  const ptc = await load(legacy ? 'dsh-tools' : roots ? 'dsh-tool-registry-ptc' : 'dsh-tool-executor-ptc')
  const value = v => ({ get: () => v })
  for (const mode of ['native', 'typescript', ...(ptc.renderToolsSdkPy ? ['python'] : [])]) {
    const ctx = new Context()
    const prompt = new Prompt(ctx, {
      ...(roots ? { personaPrefix: value(''), personaSuffix: value('') } : {}),
      ...(release.startsWith('0.4.') ? { includeHarnessIdentity: value(true), includeRuntimeContext: value(true), toolOrder: value(undefined) } : {}),
    })
    const isPtc = mode !== 'native'
    if (isPtc) {
      ctx.provide('ptcRuntime')
      ctx.set('ptcRuntime', { language: mode, programFormat: 'function-body' })
    }
    const tools = new Tools(ctx, { mode: isPtc ? 'ptc' : 'native' })
    const agent = { ctx: { preset: 'review' }, session: { header: { agentPreset: 'standard' } } }
    const context = { scope: agent, agent }
    const settings = {
      toolPromptModes: ['review'], toolPrompts: { alpha: 'First change', gamma: 'Third change', hidden: 'never' },
      contextEmbedding: { checkpoint: { mode: 'custom', template: 'Prefix' } },
    }
    const defs = ['alpha', 'beta', 'gamma'].map(name => ({
      name, parameters: { type: 'object', properties: {} }, description: 'Original ' + name,
      output: { schema: { type: 'string' }, render: String }, execute: () => assert.fail('unexpected execution'),
    }))
    for (const def of defs) tools.register(def)
    if (roots) {
      const { NativeToolRegistry, ToolStep } = await load('dsh-tools', 'pipeline')
      if (isPtc) new ptc.PtcToolRegistry(ctx, { name: 'run_code' }).mountRoot()
      else tools.setRoot(new NativeToolRegistry())
      context.toolStep = ToolStep.capture(tools, agent)
    } else if (!legacy) {
      tools.register({ ...defs[0], name: 'hidden' }, { when: () => false })
      tools.setExecutor(isPtc ? new ptc.PtcExecutor(ctx) : { describe: ts => ({ schemas: ts.map(t => projectToolSchema(t, false)) }) })
      context.toolSet = await tools.resolve({ agent, signal: new AbortController().signal })
    }
    const initial = { ...context }
    const cleanups = []
    let stream
    apply({
      systemPrompt: prompt, tools, agents: { list: () => [] },
      settings: { describe: () => [{ ns: 'dsh-polish:prompts', value: settings }], update: async () => {}, configure() {} },
      agentPresets: { list: async () => [], composedPreset: owner => owner.preset },
      effect(start) { const stop = start(); if (typeof stop === 'function') cleanups.push(stop) },
      on(key, fn, options) {
        if (key === 'llm/stream') stream = fn
        if (key === 'system-prompt/assemble') return ctx.on(key, fn, options)
        return () => {}
      },
    }, {})
    const assembly = await prompt.assemble(context)
    const expected = describeTools(defs, settings.toolPrompts, 'append')
    if (isPtc) {
      assert.deepEqual(assembly.tools.map(t => t.name), ['run_code'])
      const render = mode === 'python' ? ptc.renderToolsSdkPy : ptc.renderToolsSdk
      const sdk = assembly.sections.find(s => s.name === 'tools:sdk')
      assert.ok(assembly.sections.find(s => s.name === 'tools:ptc-only')?.text)
      assert.equal(sdk.text, render(expected.map(t => ({ ...t, output: t.output.schema }))))
    } else {
      assert.deepEqual(assembly.tools.map(t => t.description), expected.map(t => t.description))
      assert.equal(tools.get('alpha', agent), defs[0])
      if (roots) assert(context.toolStep.declares(defs[0]))
    }
    assert.equal(context.toolStep, initial.toolStep)
    assert.equal(context.toolSet, initial.toolSet)
    if (context.toolSet) assert.equal(context.toolSet.view(agent).get('alpha'), defs[0])
    assert.equal(defs[0].description, 'Original alpha')
    const blocks = new BlockAssembler()
    const options = { purpose: 'compaction', messages: [{ role: 'user', content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION.' }] }] }
    const result = stream(options, async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Body' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Body' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    for await (const chunk of result) blocks.push(chunk)
    assert.equal(blocks.blocks()[0].text, 'Prefix\n\nBody')
    for (const stop of cleanups.reverse()) stop()
    context.toolSet?.dispose()
    console.log(release, mode, 'assembly + summary OK')
  }
}
assert.ok(process.argv.length > 2, 'pass isolated DSH npm prefixes')
for (const prefix of process.argv.slice(2)) await check(prefix)
