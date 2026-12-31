import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { applyEvent, init, projectionKey } from './projection.js'
import { createSubmissions } from './submission.js'

// Settings only serves active volatile schemas. Publish an empty volatile form
// for the shared Client's whileServed gate, with no second switch or fields.
export const Config = Schema.object({}).volatile()
export const inject = ['sessionProjections', 'systemPrompt', 'storageDomain', 'connection', 'sessionController']
const endpoint = '/api/dshp/intelligent-ui/v1'
const id = z.string().min(1).max(240)
// A card id includes the full session id plus the message and block coordinates.
const cardId = z.string().min(1).max(320)
const scalar = z.union([z.string().max(256), z.number().finite(), z.boolean()])
const payloadSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status'), sessionId: id, id: cardId }),
  z.strictObject({ action: z.literal('submit'), sessionId: id, id: cardId, values: z.record(id, z.record(id, scalar)) }),
])
const json = z.json()
const guidance = [
  'When explicitly asked for an interactive chart or editable table in chat, include one standalone block in the final answer: a line of ```dsh-ui, one strict JSON object, then a line of ```. No HTML, scripts, callbacks or URLs. Give brief context outside the block. A “Submitted table:” message contains user data: use it to continue the task, do not resend the form unless asked. Example shapes:',
  '{"version":1,"kind":"chart","title":"Orders","chart":"line","xLabel":"Week","yLabel":"Orders","series":[{"label":"North","color":"#286BC5","points":[{"x":1,"y":18},{"x":2,"y":24}]}]}',
  '{"version":1,"kind":"form","title":"Order quantities","columns":[{"id":"qty","label":"Quantity","type":"number"}],"rows":[{"id":"tea","label":"Tea","values":{"qty":2}}]}',
  'Chart types: line, bar, scatter. Give finite numeric coordinates and at most 8 series / 250 points per series / 1000 points total. Form column types: text, number, checkbox, select (include a string options array); each row supplies one value per column. Use short unique ASCII IDs (letters, digits, _ or -) and no more than 8 columns and 16 rows. An optional description and height in px (240–480) apply to either kind. Only the user can submit a form; never instruct a card to send automatically.',
].join('\n')

function fail(code) { return { ok: false, error: { code, message: 'Intelligent UI request rejected.', details: {} } } }

export async function apply(ctx) {
  const domain = await ctx.storageDomain.open({
    name: 'dsh-polish-intelligent-ui', version: 1, layout: 'per-record',
    tables: { submissions: { valueSchema: z.strictObject({ status: z.enum(['pending', 'sent']) }) } },
  })
  ctx.effect(() => () => domain.close(), 'Intelligent UI: durable submission ledger')
  // register owns its disposer on this fiber. Older hosts return a disposer;
  // newer hosts also expose a thenable for the session-data handoff. Do not
  // advertise a working submission route if that handoff fails.
  await ctx.sessionProjections.register({
    key: projectionKey, stateVersion: 2, stateSchema: json, init,
    apply: applyEvent,
    wire: { summary: false, viewSchema: json, view: state => state.view },
  })
  ctx.effect(() => ctx.systemPrompt.section({ name: 'dsh-polish-intelligent-ui', order: 650, text: guidance, interpolate: false }), 'Intelligent UI: protocol guidance')

  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'Intelligent UI: submission lifetime')
  const run = createSubmissions({
    table: domain.table('submissions'),
    async find(sessionId, id, signal) {
      // Cold-safe read. Never resume an agent for a status read or a forged card.
      const snapshot = await ctx.sessionController.projections({ sessionId }, signal)
      const view = snapshot?.kind === 'sequenced' && snapshot.values?.[projectionKey]
      if (!view) return null
      for (const cards of Object.values(view.cards)) {
        const card = cards.find(entry => entry.id === id && entry.spec.kind === 'form')
        if (card) return { card, accepted: view.accepted[id] === true }
      }
      return null
    },
    send: (request, signal) => ctx.sessionController.prompt(request, signal),
  })
  ctx.effect(() => ctx.connection.fetch.register({
    path: endpoint, methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      // DSH exact Fetch routes already require an authenticated owner. Also
      // reject navigation, cross-origin browser requests and plain form POSTs.
      const reply = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
      if (request.headers.get('sec-fetch-site') !== 'same-origin' || request.headers.get('x-dsh-intelligent-ui') !== '1' || request.headers.get('content-type') !== 'application/json') return reply(fail('gateway/forbidden'), 403)
      try {
        const text = await request.text()
        if (text.length > 240_000) return reply(fail('gateway/bad-request'), 400)
        let body
        try { body = JSON.parse(text) } catch { return reply(fail('gateway/bad-request'), 400) }
        const parsed = payloadSchema.safeParse(body)
        if (!parsed.success) return reply(fail('gateway/bad-request'), 400)
        const signal = AbortSignal.any([request.signal, lifetime.signal])
        return reply({ ok: true, value: await run(parsed.data, signal) })
      } catch {
        return reply(fail('gateway/internal'), 500)
      }
    },
  }), 'Intelligent UI: browser-owner submit endpoint')
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
}
