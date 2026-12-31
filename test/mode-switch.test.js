import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { apply } from '../mode-switch/index.js'

// Only exercise the volatile channel. No real clock, Agent, Session or profile.
function host({ cold = false } = {}) {
  const value = {}, calls = [], events = [{ type: 'turn/end', data: { turn: 3 } }]
  let poll
  const agent = {
    id: 's', ctx: { preset: 'standard' }, status: 'idle',
    session: {
      events,
      append(type, data) { calls.push('append'); events.push({ type, data }) },
    },
    // Like agent-loop: maintenance owns the idle phase even though status stays idle.
    runMaintenance(task) {
      calls.push('claim')
      if (this.status !== 'idle' || this.occupied) throw new Error('already has active work')
      this.occupied = true
      return task(new AbortController().signal).finally(() => {
        this.occupied = false
        calls.push('release')
      })
    },
  }
  const ctx = {
    settings: {
      configure() {},
      describe: () => [{ ns: 'dsh-polish:mode-switch', value }],
      update(ns, patch) { calls.push('result'); Object.assign(value, patch) },
    },
    effect: fn => fn(),
    interval(fn) { poll = fn; return { dispose() {} } },
    agents: { get: id => !cold && id === agent.id ? agent : undefined },
    sessionController: { async resolveAgent(id) { calls.push(`resume:${id}`); return { agent } } },
    agentPresets: {
      composedPreset: owner => owner.preset,
      async recompose(owner, id) { calls.push('recompose'); owner.preset = id; return { id } },
    },
  }
  apply(ctx, {})
  function request(nonce, action = 'switch') {
    value.request = { nonce, action, sessionId: 's', preset: action === 'switch' ? 'minimal' : '' }
    poll()
  }
  return { agent, ctx, calls, events, value, request, poll }
}

test('running live and resumed Agents keep the current step’s tools; only a new request retries', async () => {
  for (const cold of [false, true]) {
    const h = host({ cold })
    h.agent.status = 'running'
    h.request(1)
    await tick()
    assert.deepEqual(h.calls, cold ? ['resume:s', 'result'] : ['result'])
    assert.equal(h.value.result.ok, false)
    assert.match(h.value.result.error, /运行/)
    assert.equal(h.value.result.nonce, 1)
    h.agent.status = 'idle'
    h.poll()
    apply(h.ctx, {}) // Reload with the rejected request and its result still in settings.
    await tick()
    assert.equal(h.agent.ctx.preset, 'standard')
    assert.equal(h.events.length, 1)
    h.request(2)
    await tick()
    assert.equal(h.value.result.ok, true)
    assert.equal(h.events.length, 2)
  }
})

test('idle used Session holds maintenance through async rebind and the durable selection', async () => {
  const h = host()
  const pending = Promise.withResolvers()
  h.ctx.agentPresets.recompose = async (owner, id) => {
    h.calls.push(`recompose:${id}`)
    owner.preset = await pending.promise
    return { id: owner.preset }
  }
  h.request(1)
  h.poll()
  assert.deepEqual(h.calls, ['claim', 'recompose:minimal'])
  assert.equal(h.agent.occupied, true)
  assert.equal(h.events.length, 1)
  pending.resolve('bound')
  await tick()
  h.poll()
  assert.deepEqual(h.calls, ['claim', 'recompose:minimal', 'append', 'release', 'result'])
  assert.deepEqual(h.events[1], { type: 'agent-preset/selected', data: { agentPreset: 'bound' } })
  assert.deepEqual(h.value.result, { nonce: 1, ok: true, error: '', sessionId: 's', currentPreset: 'bound' })
})

test('another maintenance owner and failed rebind never fall back to unguarded switching', async () => {
  const h = host()
  h.agent.occupied = true
  h.request(1)
  await tick()
  assert.deepEqual(h.calls, ['claim', 'result'])
  assert.equal(h.value.result.ok, false)
  h.agent.occupied = false
  h.ctx.agentPresets.recompose = async () => { throw new Error('preset unavailable') }
  h.request(2)
  await tick()
  assert.equal(h.value.result.error, 'preset unavailable')
  assert.equal(h.events.length, 1)
  assert.equal(h.agent.occupied, false)
})

test('failure to record the selection does not produce a success result', async () => {
  const h = host()
  h.agent.session.append = () => { throw new Error('append failed') }
  h.request(1)
  await tick()
  assert.equal(h.value.result.ok, false)
  assert.equal(h.value.result.error, 'append failed')
  assert.deepEqual(h.calls, ['claim', 'recompose', 'release', 'result'])
})

test('current is read-only even during a step, and cold lookup does not trigger resume', async () => {
  const live = host()
  live.agent.status = 'running'
  live.request(1, 'current')
  assert.equal(live.value.result.currentPreset, 'standard')
  assert.deepEqual(live.calls, ['result'])
  const cold = host({ cold: true })
  cold.request(1, 'current')
  assert.deepEqual(cold.calls, ['result'])
  cold.ctx.sessionController.resolveAgent = async () => ({ error: { message: 'writer held' } })
  cold.request(2)
  await tick()
  assert.equal(cold.value.result.error, 'writer held')
  assert.deepEqual(cold.calls, ['result', 'result'])
})

test('without a maintenance hook a running Agent is still protected', async () => {
  const h = host()
  delete h.agent.runMaintenance
  h.agent.status = 'running'
  h.request(1)
  assert.deepEqual(h.calls, ['result'])
  h.agent.status = 'idle'
  h.request(2)
  await tick()
  assert.deepEqual(h.calls, ['result', 'recompose', 'append', 'result'])
  assert.equal(h.value.result.ok, true)
})
