import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate } from 'node:timers/promises'

// Exercise the actual component callbacks, independently of the generated browser bundle.
const source = ['mode-switch/mode-switch', 'prompts/prompts']
  .map(path => readFileSync(new URL(`../src/client/${path}.js`, import.meta.url), 'utf8')).join('\n')
const modes = [{ id: 'standard' }, { id: 'bug', broken: 'bad yaml' }, { id: 'work', name: 'Working', isDefault: true }]
const catalog = presets => ({ ok: true, presets, builtins: presets.map(({ id }) => ({ id: `builtin:${id}`, mode: id, text: `body:${id}` })) })
const tick = () => setImmediate()

function client(fetch) {
  const state = []
  let cursor = 0
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = initial
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    useRef: value => React.useState({ current: value })[0],
    useEffect(effect, deps) {
      const i = cursor++
      if (state[i] && deps.every((d, j) => state[i].deps[j] === d)) return
      state[i]?.cleanup?.()
      state[i] = { deps, cleanup: effect() }
    },
  }
  const context = {
    React, fetch, NS_PROMPTS: 'prompts', NS_MODE_SWITCH: 'switch',
    t: (key, vars) => vars?.name ? `${key}:${vars.name}` : key,
    createStore: value => ({ get: () => value, set: next => { value = next } }), useStore: store => store.get(),
    require: () => ({ createPortal: node => node }), document: { body: {} },
    window: { addEventListener() {}, removeEventListener() {} },
  }
  runInNewContext(source, context)
  return { ...context, render(component, props) {
    cursor = 0
    const nodes = []
    function visit(node) {
      if (!node?.type) return
      nodes.push(node)
      node.children.forEach(visit)
    }
    visit(component(props))
    return {
      all: type => nodes.filter(node => node.type === type),
      button: key => nodes.find(n => n.type === 'button' && (n.props.key === key || n.children.includes(key))).props,
    }
  } }
}

async function settings(value = {}, roster = catalog(modes)) {
  const writes = [], probes = []
  const ui = client(async (url, options) => {
    if (url.endsWith('/builtins')) return { ok: true, json: () => roster }
    if (url.endsWith('/tools')) return { ok: true, json: () => ({ ok: true, tools: [{ name: 'read' }] }) }
    assert.ok(url.endsWith('/probe'))
    probes.push(JSON.parse(options.body))
    return { ok: true, json: () => ({ ok: true, effective: 'refreshed' }) }
  })
  const page = ui.makePromptsSettingsPage({ configForms: {
    describe: () => ({ getSnapshot: () => ({ view: { namespaces: [{ ns: 'prompts', value }] } }) }),
    get: () => ({ getSnapshot: () => ({ status: 'ready', value }), mutate: ops => { writes.push(structuredClone(ops)); return true } }),
  } })
  const render = () => ui.render(page)
  render()
  await tick()
  return {
    render, writes, probes, update: data => { roster = data },
    async tab(key) {
      render().button(key).onClick()
      render()
      await tick()
      return render()
    },
  }
}

test('dynamic templates: custom mode labels, per-mode preview, explicit binding, own default only', async () => {
  const value = {
    custom: [{ id: 'a', name: 'A', content: 'My text' }], active: 'a', activeByPreset: { work: 'a' },
    previewByPreset: { work: { effective: 'work preview' } }, preview: { effective: 'standard preview' },
  }
  const page = await settings(value)
  const library = page.render()
  assert.ok(library.all('b').some(n => n.children.includes('prompts.defaultFor:Working')))
  assert.ok(library.all('span').some(n => n.props.key === 'u:work' && n.children.includes('Working')))
  const mode = await page.tab('mode')
  assert.equal(mode.button('work')['aria-selected'], 'true')
  assert.equal(mode.button('bug').disabled, true)
  assert.equal(mode.all('select')[0].props.value, 'a')
  assert.deepEqual(mode.all('option').map(o => o.props.value), ['builtin:work', 'a'])
  assert.equal(mode.all('pre').at(-1).children[0], 'work preview')
  mode.button('prompts.refreshPreview').onClick()
  await tick()
  assert.deepEqual(page.probes, [{ preset: 'work' }])
  assert.deepEqual(page.writes[0][0].path, ['previewByPreset', 'work'])
  page.render().all('select')[0].props.onChange({ target: { value: 'builtin:work' } })
  assert.deepEqual(page.writes[1], [{ op: 'set', path: ['activeByPreset', 'work'], value: 'builtin:work' }])
  for (const stale of ['builtin:standard', 'default', 'missing']) {
    value.activeByPreset.work = stale
    assert.equal(page.render().all('select')[0].props.value, 'builtin:work')
    assert.equal(page.render().all('pre')[0].children[0], 'body:work')
  }
  mode.button('standard').onClick()
  assert.equal(page.render().all('select')[0].props.value, 'a')
})

test('a tab change refreshes the roster; removed/broken modes are not selectable, even if all are broken', async () => {
  const page = await settings()
  const mode = await page.tab('mode')
  mode.button('standard').onClick()
  page.update(catalog([{ id: 'review' }, { id: 'standard', broken: 'invalid' }]))
  await page.tab('system')
  assert.equal((await page.tab('mode')).all('select')[0].props.value, 'builtin:review')
  page.update(catalog([{ id: 'review', broken: 'invalid' }]))
  await page.tab('system')
  assert.equal((await page.tab('mode')).all('select').length, 0)
  assert.deepEqual(page.writes, [])
})

test('legacy builtins-only response still supplies the roster', async () => {
  const page = await settings({}, { ok: true, builtins: catalog([{ id: 'custom' }]).builtins })
  assert.equal((await page.tab('mode')).all('select')[0].props.value, 'builtin:custom')
})

test('toggling a custom preset preserves unknown and broken IDs', async () => {
  const page = await settings({ toolPromptModes: ['unknown', 'bug'] })
  const tools = await page.tab('tools')
  const inputs = tools.all('input').filter(n => n.props.type === 'checkbox')
  assert.deepEqual(inputs.map(n => n.props.checked), [false, true, false])
  assert.equal(inputs[1].props.disabled, true)
  inputs[2].props.onChange()
  page.render().button('prompts.saveTools').onClick()
  assert.deepEqual(page.writes[0].find(o => o.path[0] === 'toolPromptModes').value, ['unknown', 'bug', 'work'])
})

test('saving descriptions alone preserves the difference between omitted (all) and explicit [] (none)', async () => {
  for (const toolPromptModes of [undefined, []]) {
    const page = await settings({ toolPromptModes, toolPrompts: { edit: 'existing' } })
    const tools = await page.tab('tools')
    assert.deepEqual(tools.all('input').filter(n => n.props.type === 'checkbox').map(n => n.props.checked), modes.map(() => toolPromptModes === undefined))
    tools.all('textarea')[0].props.onChange({ target: { value: 'updated' } })
    page.render().button('prompts.saveTools').onClick()
    assert.ok(page.writes[0].every(o => o.path[0] !== 'toolPromptModes'))
    assert.deepEqual(page.writes[0].find(o => o.path[0] === 'toolPrompts').value, { edit: 'existing', read: 'updated' })
  }
})

test('PTC-only names stay editable and manual entries never create empty overrides', async () => {
  const page = await settings({ toolPrompts: { old: 'keep me' } })
  const tools = await page.tab('tools')
  assert.equal(tools.all('textarea').at(-1).props.value, 'keep me')
  const field = tools.all('input').find(n => n.props.type === 'text').props
  for (const value of ['read', 'old', '__proto__', 'two words']) {
    field.onChange({ target: { value } })
    assert.equal(page.render().button('prompts.addTool').disabled, true)
  }
  field.onChange({ target: { value: ' ptc_only ' } })
  page.render().button('prompts.addTool').onClick()
  const added = page.render()
  assert.equal(added.all('code').at(-1).children[0], 'ptc_only')
  added.all('textarea').at(-1).props.onChange({ target: { value: 'custom' } })
  added.all('textarea')[1].props.onChange({ target: { value: '' } })
  page.render().button('prompts.saveTools').onClick()
  assert.deepEqual(page.writes[0].find(o => o.path[0] === 'toolPrompts').value, { ptc_only: 'custom' })
})

test('unchecking the last mode writes an explicit empty list', async () => {
  const page = await settings({ toolPromptModes: ['work'] })
  const tools = await page.tab('tools')
  tools.all('input').filter(n => n.props.type === 'checkbox').at(-1).props.onChange()
  page.render().button('prompts.saveTools').onClick()
  assert.deepEqual(page.writes[0].find(o => o.path[0] === 'toolPromptModes').value, [])
})

test('mode switch refreshes on reopen, disables broken rows, and ignores stale/failed responses', async () => {
  const ui = client()
  let open = true, data = { presets: modes }
  const updates = []
  const child = { remote: {
    agentPresets: { list: async () => data },
    settings: { update: (_, { request }) => updates.push(request) },
  } }
  const menu = ui.makeModeSwitchMenu(child)
  const render = () => ui.render(menu, { sessionId: 's', useMenuOpenState: () => [open, on => { open = on }] })
  render()
  await tick()
  render().all('button')[0].props.onClick({ currentTarget: { getBoundingClientRect: () => ({ right: 100, top: 40 }) } })
  const broken = render().button('preset-bug')
  assert.equal(broken.disabled, true)
  assert.match(broken.title, /bad yaml/)
  broken.onClick()
  assert.ok(!updates.some(item => item.action === 'switch'))
  render().button('preset-work').onClick()
  assert.equal(updates.at(-1).preset, 'work')
  render()
  open = true
  data = { ok: true, value: { presets: [{ id: 'new' }] } }
  render()
  await tick()
  const ids = () => Array.from(ui.modeSwitchStore.get().presets, p => p.id)
  assert.deepEqual(ids(), ['new'])
  data = { ok: false }
  await ui.fetchModePresets(child)
  assert.deepEqual(ids(), ['new'])
  let resolve
  data = new Promise(done => { resolve = done })
  const old = ui.fetchModePresets(child)
  data = { presets: [] }
  await ui.fetchModePresets(child)
  resolve({ presets: modes })
  await old
  assert.deepEqual(ids(), [])
})
