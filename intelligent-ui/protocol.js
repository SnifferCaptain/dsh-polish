const MAX_BLOCK_LENGTH = 256 * 1024
const MAX_LABEL = 120
const MAX_DESCRIPTION = 500
const MAX_TEXT = 256
const MAX_SOURCE = 512
const MAX_SERIES = 8
const MAX_SERIES_POINTS = 250
const MAX_POINTS = 1000
const MAX_COORDINATE = 1e15
const MAX_COLUMNS = 8
const MAX_ROWS = 16
const MAX_OPTIONS = 16

const CHART_TYPES = new Set(['line', 'bar', 'scatter'])
const COLUMN_TYPES = new Set(['text', 'number', 'select', 'checkbox'])
const RESERVED_IDS = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype'])
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/
const COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
const FENCE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/
const DSH_INFO = /^dsh-ui[ \t]*$/
const EMPTY_INFO = /^[ \t]*$/

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function field(record, key) {
  const prop = Object.getOwnPropertyDescriptor(record, key)
  if (!prop) return undefined
  if (!Object.hasOwn(prop, 'value')) throw new TypeError('Expected a data property')
  return prop.value
}

function list(value, max, normalize) {
  if (!Array.isArray(value)) return null
  const length = field(value, 'length')
  if (!Number.isInteger(length) || length < 1 || length > max) return null
  const result = []
  for (let i = 0; i < length; i++) {
    const item = normalize(field(value, i))
    if (item === null) return null
    result.push(item)
  }
  return result
}

function displayText(value, max, optional = false) {
  if (value === undefined && optional) return undefined
  if (typeof value !== 'string' || value.length > max) return null
  return value.trim() || (optional ? undefined : null)
}

function validId(value) {
  return typeof value === 'string' && ID.test(value) && !RESERVED_IDS.has(value)
}

function normalizedHeight(value, kind) {
  return Number.isFinite(value)
    ? Math.max(240, Math.min(480, Math.round(value)))
    : kind === 'chart' ? 340 : 300
}

function chartPoint(value) {
  if (!isRecord(value)) return null
  const x = field(value, 'x')
  const y = field(value, 'y')
  const label = displayText(field(value, 'label'), MAX_LABEL, true)
  if (!Number.isFinite(x) || !Number.isFinite(y) ||
      Math.abs(x) > MAX_COORDINATE || Math.abs(y) > MAX_COORDINATE || label === null) return null
  return label === undefined ? { x, y } : { x, y, label }
}

function chartFields(value) {
  const chart = field(value, 'chart')
  const xLabel = displayText(field(value, 'xLabel'), MAX_LABEL, true)
  const yLabel = displayText(field(value, 'yLabel'), MAX_LABEL, true)
  if (!CHART_TYPES.has(chart) || xLabel === null || yLabel === null) return null

  let totalPoints = 0
  const series = list(field(value, 'series'), MAX_SERIES, item => {
    if (!isRecord(item)) return null
    const label = displayText(field(item, 'label'), MAX_LABEL)
    const color = field(item, 'color')
    if (label === null || (color !== undefined && (typeof color !== 'string' || !COLOR.test(color)))) return null
    const points = list(field(item, 'points'), Math.min(MAX_SERIES_POINTS, MAX_POINTS - totalPoints), chartPoint)
    if (!points) return null
    totalPoints += points.length
    return color === undefined ? { label, points } : { label, color: color.toLowerCase(), points }
  })
  if (!series) return null
  return {
    chart,
    ...(xLabel === undefined ? {} : { xLabel }),
    ...(yLabel === undefined ? {} : { yLabel }),
    series,
  }
}

function columnFields(value) {
  if (!isRecord(value)) return null
  const id = field(value, 'id')
  const label = displayText(field(value, 'label'), MAX_LABEL)
  const type = field(value, 'type')
  const rawOptions = field(value, 'options')
  if (!validId(id) || label === null || !COLUMN_TYPES.has(type)) return null
  if (type !== 'select') return rawOptions === undefined ? { id, label, type } : null
  // Select options are stored values as well as labels, so preserve their spelling.
  const options = list(rawOptions, MAX_OPTIONS, option => displayText(option, MAX_LABEL) === null ? null : option)
  if (!options || new Set(options).size !== options.length) return null
  return { id, label, type, options }
}

function exactRecord(value, ids) {
  if (!isRecord(value)) return false
  const keys = Reflect.ownKeys(value)
  return keys.length === ids.size && keys.every(key => ids.has(key))
}

function rowValues(value, columns, columnIds) {
  if (!exactRecord(value, columnIds)) return null
  const entries = []
  for (const column of columns) {
    const cell = field(value, column.id)
    switch (column.type) {
      case 'text':
        if (typeof cell !== 'string' || cell.length > MAX_TEXT) return null
        break
      case 'number':
        if (!Number.isFinite(cell)) return null
        break
      case 'checkbox':
        if (typeof cell !== 'boolean') return null
        break
      case 'select':
        if (!column.options.includes(cell)) return null
        break
    }
    entries.push([column.id, cell])
  }
  return Object.fromEntries(entries)
}

function formFields(value) {
  const columns = list(field(value, 'columns'), MAX_COLUMNS, columnFields)
  if (!columns) return null
  const columnIds = new Set(columns.map(column => column.id))
  if (columnIds.size !== columns.length) return null

  const rowIds = new Set()
  const rows = list(field(value, 'rows'), MAX_ROWS, row => {
    if (!isRecord(row)) return null
    const id = field(row, 'id')
    const label = displayText(field(row, 'label'), MAX_LABEL)
    if (!validId(id) || rowIds.has(id) || label === null) return null
    const values = rowValues(field(row, 'values'), columns, columnIds)
    if (!values) return null
    rowIds.add(id)
    return { id, label, values }
  })
  return rows ? { columns, rows } : null
}

/** Validate v1 data, returning a fresh allowlisted spec or null. */
export function validateSpec(value) {
  try {
    if (!isRecord(value) || field(value, 'version') !== 1) return null
    const kind = field(value, 'kind')
    if (kind !== 'chart' && kind !== 'form') return null
    const title = displayText(field(value, 'title'), MAX_LABEL)
    const description = displayText(field(value, 'description'), MAX_DESCRIPTION, true)
    if (title === null || description === null) return null
    const height = normalizedHeight(field(value, 'height'), kind)
    const fields = kind === 'chart' ? chartFields(value) : formFields(value)
    return fields && {
      version: 1, kind, title, height,
      ...(description === undefined ? {} : { description }),
      ...fields,
    }
  } catch {
    // The live API can receive non-JSON JS objects; reject throwing proxies/accessors.
    return null
  }
}

/** Return the first two valid top-level dsh-ui fences, with their zero-based opener ordinals. */
export function parseBlocks(text, locate) {
  if (typeof text !== 'string' || !text.includes('```dsh-ui')) return []
  const blocks = []
  const breaks = /\r\n?|\n/g
  let index = 0
  let open = null
  for (let start = 0; start < text.length;) {
    const br = breaks.exec(text)
    const end = br ? br.index : text.length
    const next = br ? breaks.lastIndex : text.length
    const match = FENCE.exec(text.slice(start, end))
    if (match) {
      const [, marker, info] = match
      if (open) {
        if (open.marker[0] === marker[0] && marker.length >= open.marker.length && EMPTY_INFO.test(info)) {
          if (open.address && start - open.body <= MAX_BLOCK_LENGTH) {
            let spec = null
            try {
              spec = validateSpec(JSON.parse(text.slice(open.body, start)))
            } catch {
              // Malformed JSON is not an inline block.
            }
            if (spec) blocks.push({ ...open.address, spec })
            if (blocks.length === 2) break
          }
          open = null
        }
      } else if (marker[0] !== '`' || !info.includes('`')) {
        open = { marker, body: next }
        if (marker === '```' && DSH_INFO.test(info)) open.address = locate ? locate(start) : { index: index++ }
      }
    }
    start = next
  }
  return blocks
}

function quote(value) {
  // Keep even Unicode newlines and directional controls inside the quoted field.
  return JSON.stringify(value).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** Format an exact row-id → column-id → primitive submission against the trusted form spec. */
export function submissionText(spec, input, source) {
  const form = validateSpec(spec)
  if (!form || form.kind !== 'form') return null
  if (source !== undefined && (typeof source !== 'string' || source.length > MAX_SOURCE)) return null

  try {
    if (!exactRecord(input, new Set(form.rows.map(row => row.id)))) return null
    const columnIds = new Set(form.columns.map(column => column.id))
    const lines = [`Submitted table: ${quote(form.title)}`]
    if (source) lines.push(`Source: ${quote(source)}`)
    if (form.description) lines.push(`Context: ${quote(form.description)}`)
    for (const row of form.rows) {
      const values = rowValues(field(input, row.id), form.columns, columnIds)
      if (!values) return null
      lines.push(`Row ${quote(row.label)} [${row.id}]:`)
      for (const column of form.columns) {
        lines.push(`- ${quote(column.label)} [${column.id}]: ${quote(values[column.id])}`)
      }
    }
    const text = lines.join('\n')
    return text.length <= 32_768 ? text : null
  } catch {
    return null
  }
}
