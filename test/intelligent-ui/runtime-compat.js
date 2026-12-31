// Optional offline contract check. Pass a trusted, unpacked DSH release directory
// containing {api-session-controller,llm}/lib/index.js for each version to test.
// No DSH profile, HTTP server, session, or live Agent is opened.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { apply } from 'dsh-polish/intelligent-ui'

function extract(source, name, indent = '') {
  const start = source.indexOf(`\n${indent}${name}(`)
  assert.notEqual(start, -1, name)
  const end = source.indexOf(`\n${indent}}`, start + 1)
  assert.notEqual(end, -1, name)
  return source.slice(start + 1, end + indent.length + 2)
}

async function check(dir) {
  const read = pkg => readFileSync(join(dir, pkg, 'lib/index.js'), 'utf8')
  const llm = read('llm'), api = read('api-session-controller')
  const factory = ['createMessage', 'createAssistantMessage', 'createUserMessage'].map(name => extract(llm, `function ${name}`)).join('\n')
  const command = extract(api, 'async prompt', '\t')
  const rpc = extract(api, 'async prompt', '\t\t')
  const receipt = api.includes('\nfunction hasPromptRequest(') ? extract(api, 'function hasPromptRequest') : ''
  const lookup = receipt ? '' : extract(api, 'hasPromptRequest', '\t')
  // Only the text/queue branch runs. Substitute the carrier, attachment store,
  // and final followup sink, not the published request->user conversion.
  const { createAssistantMessage, commands, controller } = runInNewContext(`
    ${factory}
    ${extract(api, 'function hasPromptContent')}
    ${extract(api, 'function resolvePromptFileReceipts')}
    ${receipt}
    const commands = { ${command}, ${lookup} }, controller = { ${rpc}, commands, ctx: {} }
    ;({ createAssistantMessage, commands, controller })
  `, {
    structuredClone, randomUUID: () => 'local-fixture-id', brandString: String, deepFreeze: Object.freeze,
    principalOf: () => undefined, SessionLogOffset: Number, remoteErrorOf: err => { throw err },
    [command.match(/__addDisposableResource\$\d+/)[0]]: (_, value) => value,
    [command.match(/__disposeResources\$\d+/)[0]]: () => {},
  })
  const sessionId = 'offline-fixture', messages = [], records = new Map()
  const agent = {
    id: sessionId, session: { seq: 0, snapshotEvents: () => [] }, inbox: { nextTurn: [], nextStep: [] },
    followup(user) { messages.push(user) }, steer() { assert.fail('not a queue') },
  }
  Object.assign(commands, {
    resolveAgent: async id => { assert.equal(id, sessionId); return agent }, promptReceipts: new WeakMap(),
    ctx: { agents: { get: () => agent }, attachments: { admitPromptContent: async parts => parts }, fileUploads: { bindPrompt: () => ({ commit() {} }) } },
  })
  let projection, route, state
  controller.projections = async () => ({ kind: 'sequenced', values: { [projection.key]: projection.wire.view(state) } })
  await apply({
    effect: fn => fn(), inject() {}, sessionController: controller, systemPrompt: { section() {} },
    storageDomain: { async open() { return { table: () => ({ get: k => records.get(k), put: async (k, v) => records.set(k, v) }) } } },
    sessionProjections: { register(def) { projection = def } }, connection: { fetch: { register(def) { route = def } } },
  })
  const form = { version: 1, kind: 'form', title: 'Plan', columns: [{ id: 'n', type: 'number', label: 'Count' }], rows: [{ id: 'a', label: 'A', values: { n: 1 } }] }
  const message = createAssistantMessage({ content: [{ type: 'text', text: '```dsh-ui\n' + JSON.stringify(form) + '\n```' }], source: { provider: 'stub', model: 'stub' } })
  state = projection.apply(projection.init({ id: sessionId }), { type: 'assistant/message', seq: 8, surfaceOp: 'append', data: { turn: 1, message } })
  state = projection.apply(state, { type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'completed' } } })
  const id = state.view.cards[1][0].id
  const request = () => route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'sec-fetch-site': 'same-origin', 'x-dsh-intelligent-ui': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, id, action: 'submit', values: { a: { n: 17 } } }),
  }))
  for (let i = 0; i < 2; i++) assert.equal((await (await request()).json()).value.status, 'sent')
  assert.equal(messages.length, 1)
  const [user] = messages
  assert.equal(user.role, 'user')
  assert.equal(user.source.kind, 'user')
  assert.equal(user.source.rpcId, id)
  assert.match(user.content[0].text, /\[n\]: 17/)
  const next = projection.apply(state, { type: 'agent/inbox/spliced', data: { inserted: messages } })
  assert.equal(next.view.accepted[id], true)
  console.log(`${basename(dir)}: model fence -> Host route -> published prompt handlers -> one simulated followup -> receipt OK`)
}
assert.ok(process.argv.length > 2, 'pass one or more trusted unpacked release directories')
for (const dir of process.argv.slice(2)) await check(dir)
