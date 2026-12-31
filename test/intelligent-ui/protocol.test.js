import assert from 'node:assert/strict'
import test from 'node:test'
import { parseBlocks, submissionText, validateSpec } from '../../intelligent-ui/protocol.js'

function chart() {
  return {
    version: 1,
    kind: 'chart',
    title: 'Measured temperature',
    chart: 'line',
    series: [{ label: 'Series A', points: [{ x: 0, y: -1 }, { x: 1, y: 2 }] }],
  }
}

function form() {
  return {
    version: 1,
    kind: 'form',
    title: 'Edit shipment',
    columns: [
      { id: 'note', label: 'Note', type: 'text' },
      { id: 'qty', label: 'Quantity', type: 'number' },
      { id: 'lane', label: 'Lane', type: 'select', options: ['Air', 'Road'] },
      { id: 'ready', label: 'Ready?', type: 'checkbox' },
    ],
    rows: [
      { id: 'east', label: 'East', values: { note: '', qty: 1, lane: 'Air', ready: false } },
      { id: 'west', label: 'West', values: { note: '  keep  ', qty: 0, lane: 'Road', ready: true } },
    ],
  }
}

function edits() {
  return {
    west: { ready: false, lane: 'Air', qty: 6, note: '' },
    east: { lane: 'Road', note: 'new', qty: 0, ready: true },
  }
}

function fence(value) {
  return '```dsh-ui\n' + JSON.stringify(value) + '\n```'
}

test('parses at most two closed opt-in fences and retains invalid-candidate ordinals', () => {
  const text = [
    'Introductory prose',
    '```dsh-ui\nthis is not JSON\n```',
    fence({ version: 2, kind: 'chart' }),
    fence(chart()),
    fence(null),
    fence(form()),
    fence(chart()),
  ].join('\n')
  assert.deepEqual(parseBlocks(text), [
    { index: 2, spec: validateSpec(chart()) },
    { index: 4, spec: validateSpec(form()) },
  ])
})

test('ignores plain, inline, other-language, nested, and unclosed examples', () => {
  const value = JSON.stringify(chart())
  const text = [
    value,
    'Here is ` ```dsh-ui ' + value + ' ``` ` inline.',
    '```json\n' + value + '\n```',
    '````markdown\n' + fence(chart()) + '\n````',
    '````dsh-ui\n' + value + '\n````',
    '~~~text\n' + fence(chart()) + '\n~~~',
    '```dsh-ui-plus\n' + value + '\n```',
    '> ```dsh-ui\n> ' + value + '\n> ```',
    '    ```dsh-ui\n    ' + value + '\n    ```',
    '```dsh-ui\n' + value,
  ].join('\n')
  assert.deepEqual(parseBlocks(text), [])
  assert.deepEqual(parseBlocks(null), [])
  assert.deepEqual(parseBlocks({ toString: () => fence(chart()) }), [])
})

test('accepts CRLF, optional trailing marker whitespace and a closing marker at EOF', () => {
  const text = '  ```dsh-ui \t\r\n' + JSON.stringify(chart()) + '\r\n ```\t '
  assert.deepEqual(parseBlocks(text), [{ index: 0, spec: validateSpec(chart()) }])
})

test('skips oversized fences and recovers at the next opener', () => {
  const value = JSON.stringify(chart())
  const text = '```dsh-ui\n' + ' '.repeat(256 * 1024) + value + '\n```\n' + fence(chart())
  assert.deepEqual(parseBlocks(text), [{ index: 1, spec: validateSpec(chart()) }])
})

test('normalizes chart defaults, known display fields, and allowlists properties', () => {
  const source = chart()
  source.title = ' Measured temperature '
  source.description = ' Sensor A '
  source.height = 481
  source.xLabel = ' Seconds '
  source.yLabel = ' '
  source.action = 'run-command'
  source.series[0].color = '#AbC'
  source.series[0].onClick = 'non-data'
  source.series[0].points[0] = { x: -1, y: -2, label: ' Minimum ', fill: 'red' }
  assert.deepEqual(validateSpec(source), {
    version: 1,
    kind: 'chart',
    title: 'Measured temperature',
    description: 'Sensor A',
    height: 480,
    chart: 'line',
    xLabel: 'Seconds',
    series: [{ label: 'Series A', color: '#abc', points: [{ x: -1, y: -2, label: 'Minimum' }, { x: 1, y: 2 }] }],
  })
  assert.equal(source.series[0].color, '#AbC')
  assert.equal(validateSpec(chart()).height, 340)
  assert.equal(validateSpec({ ...chart(), height: '400' }).height, 340)
  assert.equal(validateSpec({ ...chart(), height: -1 }).height, 240)
  assert.equal(validateSpec({ ...chart(), height: 294.6 }).height, 295)
  for (const type of ['bar', 'scatter']) assert.equal(validateSpec({ ...chart(), chart: type }).chart, type)
})

test('rejects unsupported chart types and invalid labels, colors, and coordinates', () => {
  const invalidSpecs = [
    null, [], new Date(), { ...chart(), version: '1' }, { ...chart(), version: 2 },
    { ...chart(), kind: 'script' }, { ...chart(), chart: 'pie' },
    { ...chart(), title: ' ' }, { ...chart(), title: 'x'.repeat(121) },
    { ...chart(), description: 'x'.repeat(501) }, { ...chart(), xLabel: ['s'] },
    { ...chart(), series: [] },
  ]
  for (const color of ['red', 'url(https://example.test)', '#AB12', '#abc\n', null]) {
    const value = chart()
    value.series[0].color = color
    invalidSpecs.push(value)
  }
  for (const x of ['1', NaN, Infinity, -1e16, null, undefined]) {
    const value = chart()
    value.series[0].points[0].x = x
    invalidSpecs.push(value)
  }
  for (const value of invalidSpecs) assert.equal(validateSpec(value), null)
})

test('enforces both chart series/point bounds and a total point cap', () => {
  const series = (count, size) => Array.from({ length: count }, () => ({
    label: 'S', points: Array.from({ length: size }, () => ({ x: -1e15, y: 1e15 })),
  }))
  assert.ok(validateSpec({ ...chart(), series: series(8, 125) }))
  assert.equal(validateSpec({ ...chart(), series: series(8, 126) }), null)
  assert.equal(validateSpec({ ...chart(), series: series(9, 1) }), null)
  assert.ok(validateSpec({ ...chart(), series: series(4, 250) }))
  assert.equal(validateSpec({ ...chart(), series: series(1, 251) }), null)
  assert.equal(validateSpec({ ...chart(), series: series(1, 0) }), null)
  assert.equal(validateSpec({ ...chart(), series: new Array(1) }), null)
})

test('normalizes editable form columns, values and select options', () => {
  const value = form()
  value.description = ' Adjust the cells '
  value.rows[0].removeOnly = false
  value.columns[0].disabled = true
  const spec = validateSpec(value)
  assert.equal(spec.height, 300)
  assert.equal(spec.description, 'Adjust the cells')
  assert.deepEqual(spec.columns.map(({ type }) => type), ['text', 'number', 'select', 'checkbox'])
  assert.deepEqual(spec.columns[2].options, ['Air', 'Road'])
  assert.equal(spec.rows[1].values.note, '  keep  ')
  assert.equal(spec.rows[1].values.qty, 0)
  assert.equal(spec.rows[0].values.note, '')
  assert.equal(spec.rows[0].values.ready, false)
  assert.equal(Object.hasOwn(spec.rows[0], 'removeOnly'), false)
  assert.equal(Object.hasOwn(spec.columns[0], 'disabled'), false)
  assert.deepEqual(validateSpec(spec), spec)
})

test('preserves significant whitespace in select options and requires exact membership', () => {
  const value = form()
  value.columns[2].options[0] = ' Air '
  value.rows[0].values.lane = ' Air '
  assert.equal(validateSpec(value).columns[2].options[0], ' Air ')
  assert.equal(submissionText(value, edits()), null)
  const input = edits()
  input.west.lane = ' Air '
  assert.match(submissionText(value, input), /\[lane\]: " Air "/)
})

test('rejects duplicate or unsafe form IDs, invalid selector options, and mismatched cells', () => {
  const invalidForms = [
    value => { value.columns[1].id = 'note' },
    value => { value.rows[1].id = 'east' },
    value => { value.columns[1].id = 'constructor' },
    value => { value.rows[0].id = '__proto__' },
    value => { value.rows[0].id = 'toString' },
    value => { value.rows[0].id = 'x'.repeat(49) },
    value => { value.rows[0].id = ' bad' },
    value => { value.rows[0].id = 'bad\n' },
    value => { value.columns[0].type = 'password' },
    value => { value.columns[0].options = ['wrong'] },
    value => { value.columns[2].options = ['Air', 'Air'] },
    value => { value.columns[2].options = ['Air', ' '] },
    value => { value.columns[2].options = [] },
    value => { delete value.columns[2].options },
    value => { value.rows[0].values.note = 'x'.repeat(257) },
    value => { value.rows[0].values.ready = 'false' },
    value => { value.rows[0].values.qty = '1' },
    value => { value.rows[0].values.lane = 'air' },
    value => { delete value.rows[0].values.qty },
    value => { value.rows[0].values.injected = true },
    value => { value.rows[0].values = Object.create(value.rows[0].values) },
  ]
  for (const mutate of invalidForms) {
    const value = form()
    mutate(value)
    assert.equal(validateSpec(value), null, mutate.toString())
  }
})

test('enforces form size and nonempty dimensions', () => {
  const table = (columns, rows) => ({
    version: 1, kind: 'form', title: 'Grid',
    columns: Array.from({ length: columns }, (_, i) => ({ id: `c${i}`, label: `C ${i}`, type: 'checkbox' })),
    rows: Array.from({ length: rows }, (_, i) => ({
      id: `r${i}`, label: `R ${i}`, values: Object.fromEntries(Array.from({ length: columns }, (_, j) => [`c${j}`, false])),
    })),
  })
  assert.ok(validateSpec(table(8, 16)))
  assert.equal(validateSpec(table(9, 16)), null)
  assert.equal(validateSpec(table(8, 17)), null)
  assert.equal(validateSpec(table(0, 1)), null)
  assert.equal(validateSpec(table(1, 0)), null)
  const value = form()
  value.columns[2].options = ['Air', 'Road', ...Array.from({ length: 14 }, (_, i) => `X${i}`)]
  assert.ok(validateSpec(value))
  value.columns[2].options.push('Overflow')
  assert.equal(validateSpec(value), null)
})

test('formats submitted values with the trusted title, labels, and ordering', () => {
  assert.equal(submissionText(form(), edits(), 'assistant:42/ui:0'), [
    'Submitted table: "Edit shipment"',
    'Source: "assistant:42/ui:0"',
    'Row "East" [east]:',
    '- "Note" [note]: "new"',
    '- "Quantity" [qty]: 0',
    '- "Lane" [lane]: "Road"',
    '- "Ready?" [ready]: true',
    'Row "West" [west]:',
    '- "Note" [note]: ""',
    '- "Quantity" [qty]: 6',
    '- "Lane" [lane]: "Air"',
    '- "Ready?" [ready]: false',
  ].join('\n'))
  assert.doesNotMatch(submissionText(form(), edits()), /^Source:/m)
})

test('quotes multiline and bidirectional text and rejects invalid submissions', () => {
  const value = form()
  value.title = 'Heading\nFake metadata'
  const input = edits()
  input.east.note = '"\\\nRow fake\u2028\u202e'
  assert.match(submissionText(value, input, 'id\nFake source'), /Heading\\nFake metadata/)
  assert.match(submissionText(value, input, 'id\nFake source'), /id\\nFake source/)
  const noteLine = submissionText(value, input).split('\n').find(line => line.startsWith('- "Note"'))
  assert.equal(noteLine, '- "Note" [note]: "\\"\\\\\\nRow fake\\u2028\\u202e"')
  assert.equal(submissionText(chart(), input), null)
  assert.equal(submissionText(value, input, { location: 'forged' }), null)
  assert.equal(submissionText(value, input, 'x'.repeat(513)), null)
  const invalidEdits = [
    submitted => { delete submitted.east },
    submitted => { submitted.north = submitted.east },
    submitted => { submitted.title = 'forged' },
    submitted => { submitted.east.label = 'forged' },
    submitted => { submitted.east.qty = Infinity },
    submitted => { submitted.east.qty = '4' },
    submitted => { delete submitted.east.note },
    submitted => { submitted.east.note = 'x'.repeat(257) },
    submitted => { submitted.east.lane = 'road' },
    submitted => { submitted.east.ready = 1 },
  ]
  for (const mutate of invalidEdits) {
    const submitted = edits()
    mutate(submitted)
    assert.equal(submissionText(value, submitted), null, mutate.toString())
  }
})

test('never executes accessors and rejects prototype-backed or extra prototype keys', () => {
  let called = false
  const get = () => { called = true; return 'injected' }
  assert.equal(validateSpec(Object.defineProperty(chart(), 'title', { get })), null)
  const value = form()
  Object.defineProperty(value.rows[0].values, 'note', { get })
  assert.equal(validateSpec(value), null)
  const submitted = edits()
  Object.defineProperty(submitted.east, 'note', { get })
  assert.equal(submissionText(form(), submitted), null)
  assert.equal(submissionText(form(), Object.create(edits())), null)
  assert.equal(submissionText(form(), JSON.parse('{"east":{"__proto__":{},"note":"","qty":1,"lane":"Air","ready":false},"west":{"note":"","qty":0,"lane":"Road","ready":true}}')), null)
  assert.ok(submissionText(form(), Object.assign(Object.create(null), edits())))
  assert.equal(called, false)
  assert.equal({}.injected, undefined)
})
