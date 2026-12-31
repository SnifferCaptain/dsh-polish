import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { apply } from 'dsh-polish/intelligent-ui'
import { applyEvent, init, projectionKey } from '../../intelligent-ui/projection.js'

const root = new URL('../../', import.meta.url)
const read = path => readFileSync(new URL(path, root), 'utf8')
const sessionId = 's'.repeat(240)
const form = {
  version: 1, kind: 'form', title: 'Menu', description: 'Choose tomorrow’s lunch', height: 265,
  columns: [
    { id: 'name', type: 'text', label: 'Name' }, { id: 'qty', type: 'number', label: 'Quantity' },
    { id: 'size', type: 'select', label: 'Size', options: ['S', 'M'] }, { id: 'hot', type: 'checkbox', label: 'Hot' },
  ],
  rows: [{ id: 'tea', label: 'Tea', values: { name: 'Jasmine', qty: 1, size: 'S', hot: false } }],
}
function project(spec) {
  const text = '```dsh-ui\n' + JSON.stringify(spec) + '\n```'
  return [
    { type: 'assistant/message', surfaceOp: 'append', seq: 9, data: { turn: 2, message: {
      role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }],
    } } },
    { type: 'turn/end', seq: 10, data: { turn: 2, reason: { kind: 'completed' } } },
  ].reduce(applyEvent, init({ id: sessionId })).view
}

// Exercise the actual view functions, refs, effects and callbacks without a
// browser, a dependency on a second React install, or a network connection.
// In archive isolation the component sources are inlined in the root Client.
function createTail(React, fetch, sessionStorage) {
  const ctx = {}, t = key => key.split('.').pop()
  const args = ['React', 'fetch', 'sessionStorage', 't', 'dshI18nRevision', 'ctx']
  const values = [React, fetch, sessionStorage, t, 0, ctx]
  const client = read('lib/client.js')
  const start = client.indexOf('function makeIntelligentUiTail(')
  const end = client.indexOf('const INTELLIGENT_UI_CSS', start)
  assert.ok(start > 0 && end > start)
  return Function(...args, `${client.slice(start, end)}\nreturn makeIntelligentUiTail(ctx)`)(...values)
}

function mount(view, { fetch = () => assert.fail('unexpected fetch'), storage = new Map(), input, allowed = true } = {}) {
  const hooks = []
  let cursor, dirty, effects, nodes
  const viewport = { clientWidth: 520, clientHeight: 140, getBoundingClientRect: () => ({ left: 0, top: 0, width: 520, height: 140 }) }
  const React = {
    Component: class { constructor(props) { this.props = props } }, Fragment: Symbol(), memo: fn => fn,
    createElement(type, props, ...children) {
      const attrs = { ...props, children: children.flat() }
      if (type === React.Fragment) return attrs.children
      if (typeof type === 'function') return type.prototype?.render ? new type(attrs).render() : type(attrs)
      if (props?.ref) props.ref.current = viewport
      const node = { type, ...attrs }
      nodes.push(node)
      return node
    },
    useState(initial) {
      const slot = cursor++
      if (!(slot in hooks)) hooks[slot] = typeof initial === 'function' ? initial() : initial
      return [hooks[slot], next => {
        const value = typeof next === 'function' ? next(hooks[slot]) : next
        if (!Object.is(value, hooks[slot])) { hooks[slot] = value; dirty = true }
      }]
    },
    useRef(initial) { return hooks[cursor++] ??= { current: initial } },
    useMemo(fn, deps) {
      const slot = cursor++, prev = hooks[slot]
      if (!prev || deps.some((v, i) => !Object.is(prev.deps[i], v))) hooks[slot] = { value: fn(), deps }
      return hooks[slot].value
    },
    useCallback: fn => fn, useId: () => 'chart-id', useSyncExternalStore: (_, get) => get(),
    useEffect(fn, deps) { React.useMemo(() => effects.push(fn), deps) },
  }
  const Tail = createTail(React, fetch, { getItem: key => storage.get(key), setItem: (k, v) => storage.set(k, v) })
  const props = {
    turn: { turn: 2, status: 'closed' }, sessionId,
    useProjection(key, select) { assert.equal(key, projectionKey); return select(view) },
    useAccess(action) { assert.equal(action, 'session/prompt'); return allowed },
    useInput: input ? select => select(input) : undefined,
  }
  function render() {
    for (let i = 0; i < 5; ++i) {
      cursor = 0; dirty = false; effects = []; nodes = []
      Tail(props)
      for (const effect of effects) effect()
      if (!dirty) return
    }
    assert.fail('render did not settle')
  }
  render()
  return { render, props, get: type => nodes.find(n => n.type === type), all: () => nodes,
    css: name => nodes.find(n => n.className?.split(' ').includes('dsh-iu-chart-' + name)) }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

test('editing, reload, trusted double click, Host POST and native queue agree on one exact user message', async () => {
  const view = project(form), calls = [], actions = [], records = new Map()
  let route
  await apply({
    effect: fn => fn(), inject() {}, systemPrompt: { section() {} },
    sessionProjections: { register() { return () => {} } },
    storageDomain: { async open() { return { table: () => ({ get: k => records.get(k), put: async (k, v) => records.set(k, v) }) } } },
    connection: { fetch: { register(def) { route = def } } },
    sessionController: {
      async projections() { return { kind: 'sequenced', values: { [projectionKey]: view } } },
      async prompt(request) { calls.push(request); return { accepted: true } },
    },
  })
  const input = { draft: '', attachmentIds: [], phase: 'plain' }, storage = new Map()
  const id = view.cards[2][0].id
  storage.set(`dsh-polish-intelligent-ui:v1:recent:${id}`, JSON.stringify({ tea: { size: 'stale', qty: {}, extra: 1 } }))
  const fetch = (path, options) => {
    assert.equal(path, route.path)
    actions.push(JSON.parse(options.body).action)
    return route.fetch(new Request('http://localhost' + path, { ...options, headers: { ...options.headers, 'sec-fetch-site': 'same-origin' } }))
  }
  const options = { input, storage, fetch }
  let ui = mount(view, { ...options, allowed: false })
  assert.equal(ui.get('button').disabled, true)
  assert.deepEqual(actions, [])
  ui = mount(view, options)
  await settle(); ui.render()
  assert.equal(ui.get('button').disabled, false)
  assert.equal(ui.get('select').value, 'S')
  for (const [type, event] of [['textarea', { value: 'Green\ntea' }], ['number', { valueAsNumber: NaN }],
    ['number', { valueAsNumber: 2.5 }], ['select', { value: 'M' }], ['checkbox', { checked: true }]]) {
    ui.all().find(n => n.type === type).onChange({ currentTarget: event })
    ui.render()
    assert.equal(ui.get('button').disabled, Number.isNaN(event.valueAsNumber))
    assert.equal(ui.get('section').style.height, 265)
  }
  const preview = ui.get('pre').children[0]
  assert.match(preview, /Context: "Choose tomorrow’s lunch"/)
  assert.match(preview, /Green\\ntea/)
  assert.match(preview, /\[qty\]: 2.5/)
  assert.match(preview, /\[size\]: "M"/)
  assert.match(preview, /\[hot\]: true/)
  ui = mount(view, options)
  await settle(); ui.render()
  assert.equal(ui.get('pre').children[0], preview)
  const click = { nativeEvent: { isTrusted: true } }
  for (const phase of ['sending', 'adjudicating', 'submitting']) {
    input.phase = phase; ui.render()
    assert.equal(ui.get('button').disabled, true)
    ui.get('button').onClick(click)
  }
  input.phase = 'plain'; ui.render()
  ui.get('button').onClick({ nativeEvent: { isTrusted: false } })
  assert.deepEqual(actions, ['status', 'status'])
  ui.get('button').onClick(click); ui.get('button').onClick(click)
  await settle(); ui.render()
  assert.deepEqual(actions, ['status', 'status', 'submit'])
  assert.deepEqual(calls, [{ requestId: id, sessionId, mode: 'queue', content: [{ type: 'text', text: preview }] }])
  assert.equal(ui.get('button').disabled, true)
  assert.equal(ui.get('section').style.height, 265)
  ui = mount(view, options); await settle(); ui.render()
  assert.equal(ui.get('button').disabled, true)
  assert.equal(ui.get('section').style.height, 265)
  assert.equal(calls.length, 1)
})

for (const chart of ['line', 'bar', 'scatter']) test(`${chart}: real plot callbacks select, hide, zoom and reload inside a fixed viewport`, () => {
  const view = project({ version: 1, kind: 'chart', chart, title: 'Sales', height: 310,
    series: ['Tea', 'Coffee'].map((label, i) => ({ label, points: [{ x: 1, y: -3 - i }, { x: 3, y: 5 + i }] })) })
  const storage = new Map()
  let ui = mount(view, { storage })
  const height = () => assert.equal(ui.get('section').style.height, 310)
  height()
  assert.equal(ui.get('svg').viewBox, '0 0 520 140')
  assert.ok(ui.css(chart === 'line' ? 'trace' : 'marks').d.length > 0)
  ui.css('point-button').onClick(); ui.render(); height()
  assert.match(ui.css('detail-text').title, /Coffee/)
  ui.css('series').onClick(); ui.render(); height()
  assert.equal(ui.css('series')['aria-pressed'], false)
  ui.get('range').onChange({ currentTarget: { value: '50' } }); ui.render(); height()
  assert.equal(ui.get('range').value, 50)
  ui = mount(view, { storage }); height()
  assert.equal(ui.get('range').value, 50)
  assert.equal(ui.css('series')['aria-pressed'], false)
  assert.match(ui.css('detail-text').title, /Coffee/)
  const mark = ui.css(chart === 'bar' ? 'active-bar' : 'active-dot')
  const point = chart === 'bar' ? { clientX: mark.x + mark.width / 2, clientY: mark.y + mark.height / 2 } : { clientX: mark.cx, clientY: mark.cy }
  ui.get('svg').onClick({ clientX: 0, clientY: 0 }); ui.render()
  assert.equal(ui.css('detail-text').title, undefined)
  ui.get('svg').onClick(point); ui.render()
  assert.match(ui.css('detail-text').title, /Coffee/)
  ui.css('reset').onClick(); ui.render(); height()
  assert.equal(ui.get('range').value, 0)
  ui.props.turn.status = 'open'; ui.render(); assert.equal(ui.get('section'), undefined)
  ui.props.turn = { turn: 2, status: 'closed', end: { data: { reason: { kind: 'error' } } } }
  ui.render(); assert.equal(ui.get('section'), undefined)
})
