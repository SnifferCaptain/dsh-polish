import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply } from 'dsh-polish/intelligent-ui'
import { applyEvent, init, projectionKey } from '../../intelligent-ui/projection.js'

const self = fileURLToPath(import.meta.url)
const sessionId = 'isolated-intelligent-ui-test'
const form = { version: 1, kind: 'form', title: 'Purchase', columns: [{ id: 'quantity', label: 'Quantity', type: 'number' }], rows: [{ id: 'tea', label: 'Tea', values: { quantity: 1 } }] }
const content = [{ type: 'text', text: '```dsh-ui\n' + JSON.stringify(form) + '\n```' }]
const events = [
  { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, message: { role: 'assistant', source: { kind: 'model' }, content } } },
  { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
]
const view = events.reduce(applyEvent, init({ id: sessionId })).view
const id = view.cards[1][0].id

async function phase(kind, directory) {
  const ledger = join(directory, 'ledger.json')
  const admissions = join(directory, 'admissions.jsonl')
  let route
  let count = 0
  const effects = new Map()
  const fsTable = {
    get(key) { return existsSync(ledger) ? JSON.parse(readFileSync(ledger, 'utf8'))[key] : undefined },
    async put(key, value) {
      const contents = existsSync(ledger) ? JSON.parse(readFileSync(ledger, 'utf8')) : {}
      const staged = ledger + '.tmp'
      writeFileSync(staged, JSON.stringify({ ...contents, [key]: value }), { flush: true })
      renameSync(staged, ledger)
      if (kind === 'disable-during-reserve') effects.get('Intelligent UI: submission lifetime')()
    },
  }
  await apply({
    inject() {},
    effect(register, label) { effects.set(label, register()) },
    storageDomain: { async open() { return { table: () => fsTable, close() {} } } },
    sessionProjections: { register() {} },
    systemPrompt: { section() {} },
    connection: { fetch: { register(def) { route = def } } },
    sessionController: {
      async projections() { return { kind: 'sequenced', values: { [projectionKey]: view } } },
      async prompt(request) {
        count++
        if (kind === 'reopen' || kind === 'disable-during-reserve') assert.fail('a second admission must not occur')
        assert.deepEqual(Object.values(JSON.parse(readFileSync(ledger, 'utf8'))), [{ status: 'pending' }])
        appendFileSync(admissions, JSON.stringify(request) + '\n', { flush: true })
        if (kind === 'crash') process.exit(81) // No receipt reaches the caller; nothing writes `sent`.
        await new Promise(resolve => setImmediate(resolve))
        return { accepted: true }
      },
    },
  })
  const post = async action => {
    const res = await route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'x-dsh-intelligent-ui': '1' },
      body: JSON.stringify({ action, sessionId, id, ...(action === 'submit' ? { values: { tea: { quantity: 7 } } } : {}) }),
    }))
    assert.equal(res.status, 200)
    return (await res.json()).value.status
  }
  if (kind === 'parallel') {
    assert.equal(await post('status'), 'ready')
    const outcomes = await Promise.all(Array.from({ length: 64 }, () => post('submit')))
    assert.equal(count, 1)
    assert.ok(outcomes.includes('sent'))
    assert.ok(outcomes.every(status => status === 'pending' || status === 'sent'))
    assert.equal(await post('status'), 'sent')
  } else if (kind === 'crash') {
    await post('submit')
    assert.fail('native admission simulator should have terminated this process')
  } else {
    if (kind === 'reopen') assert.equal(await post('status'), 'pending')
    assert.equal(await post('submit'), 'pending')
    assert.equal(count, 0)
  }
}

if (process.argv[2] === '--isolated-phase') {
  await phase(process.argv[3], process.argv[4])
} else {
  const root = fileURLToPath(new URL('./', import.meta.url))
  function isolated(run) {
    const directory = realpathSync(mkdtempSync(join(root, '.tmp-iu-ledger-')))
    const runPhase = (kind, exitCode = 0) => {
      const result = spawnSync(process.execPath, [self, '--isolated-phase', kind, directory], { stdio: 'inherit', timeout: 5000 })
      if (result.error) throw result.error
      assert.equal(result.status, exitCode, `${kind} exit status`)
    }
    try {
      run(directory, runPhase)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  test('64 concurrent POSTs admit exactly one user message with a durable reservation first', () => isolated((dir, run) => {
    run('parallel')
    const lines = readFileSync(join(dir, 'admissions.jsonl'), 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    assert.deepEqual(JSON.parse(lines[0]), {
      requestId: id, sessionId, mode: 'queue', content: [{ type: 'text', text: 'Submitted table: "Purchase"\nSource: "DSH reply #2"\nRow "Tea" [tea]:\n- "Quantity" [quantity]: 7' }],
    })
  }))

  test('a process that dies after admission leaves one message and cannot resend on restart', () => isolated((dir, run) => {
    run('crash', 81)
    run('reopen')
    assert.equal(readFileSync(join(dir, 'admissions.jsonl'), 'utf8').trim().split('\n').length, 1)
    assert.deepEqual(Object.values(JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'))), [{ status: 'pending' }])
  }))

  test('disabling during reservation prevents admission and leaves an at-most-once record', () => isolated((dir, run) => {
    run('disable-during-reserve')
    run('reopen')
    assert.equal(existsSync(join(dir, 'admissions.jsonl')), false)
  }))
}
