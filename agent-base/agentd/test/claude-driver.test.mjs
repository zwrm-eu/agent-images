// Driver-level tests for the claude harness's turn state machine, against a
// fake SDK query (the createClaudeDriver startQuery seam). No CLI, no
// network, no VM. The fake plays the CLI's side of the stream-json wire: it
// pulls prompts from the driver's input like the SDK's eager pump does, and
// the test scripts the messages the CLI would send back.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CLAUDE_SESSION_ENV, brokeredModelEnv, brokeredModelSettings, classifyRunError, createClaudeDriver } from '../drivers/claude.mjs'
import { TurnEventContext } from '../turn-events.mjs'
import { createTaskLedger, levelTaskTtlMs } from '../drivers/claude-tasks.mjs'

const GRACE_MS = 100

// fakeQuery stands in for the SDK's query(): the driver iterates it for CLI
// messages; send() delivers one, end() closes the stream.
function fakeQuery() {
  const fake = { prompts: [], inbox: [], waiters: [], done: false }
  fake.send = (msg) => {
    const w = fake.waiters.shift()
    if (w) w({ value: msg, done: false })
    else fake.inbox.push(msg)
  }
  fake.end = () => {
    fake.done = true
    for (const w of fake.waiters.splice(0)) w({ value: undefined, done: true })
  }
  fake.startQuery = ({ prompt, options }) => {
    fake.options = options
    ;(async () => {
      for await (const item of prompt) fake.prompts.push(item)
    })()
    return {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            if (fake.inbox.length) return Promise.resolve({ value: fake.inbox.shift(), done: false })
            if (fake.done) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => fake.waiters.push(resolve))
          },
        }
      },
      interrupt: async () => {},
      setModel: async () => {},
      setPermissionMode: async () => {
        if (fake.setModeGate) await fake.setModeGate
        if (fake.setModeError) throw fake.setModeError
      },
      supportedCommands: async () => [],
      getContextUsage: async () => fake.contextUsage ?? {},
    }
  }
  return fake
}

// newHarness mirrors the turn boundaries server.mjs's setState draws (begin
// before a working status, complete on idle) over the real TurnEventContext,
// and stamps events the way EventPusher does. Hooks run on every emit, so a
// test can act at an exact point in the stream instead of racing a timer.
function newHarness() {
  const events = []
  const hooks = []
  const parks = []
  let n = 0
  const turns = new TurnEventContext(() => `turn-${++n}`)
  const emit = (type, payload, opts = {}) => {
    const turnId = Object.hasOwn(opts, 'turnId') ? opts.turnId : turns.implicitEventTurnId(type)
    const ev = { type, payload, turnId, at: performance.now() }
    events.push(ev)
    for (const hook of hooks) hook(ev)
  }
  const s = {
    id: 'sess-1',
    state: 'idle',
    harness: 'claude',
    sdkSessionId: null,
    pending: new Map(),
    parks: new Map(),
    backgroundTasks: createTaskLedger(),
    pusher: { emit, turns },
    lastResult: null,
    ending: false,
  }
  const h = {
    log: () => {},
    syncToDisk: async () => {},
    setState: (sess, state, extra = {}) => {
      if (state === 'working' && !turns.activeTurnId) {
        const started = turns.begin('claude')
        emit('turn.started', started.payload, { turnId: started.turnId })
      }
      if (state === 'idle' && turns.activeTurnId) {
        const completed = turns.complete('completed')
        emit('turn.completed', completed.payload, { turnId: completed.turnId })
      }
      if (sess.state === state) return
      sess.state = state
      emit('session.status', { state, ...extra })
    },
    rotateTurn: () => {},
    isTurnDraining: () => turns.drainingTurnId !== null,
    resumeIfUnblocked: () => {},
    isEscalatedTool: () => false,
    textResult: (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }),
    // Records each park and resolves it at once as a deadline wake would.
    parkTurn: async (_sess, kind, payload, deadline, resultText) => {
      parks.push({ kind, payload, deadline })
      return { content: [{ type: 'text', text: resultText('') }] }
    },
    VERSION: '0.0.0-test',
    MAX_SLEEP_SECONDS: 3600,
  }
  return { s, h, events, hooks, parks }
}

function build(spec = {}) {
  process.env.ZWRM_CLAUDE_BIN = process.execPath
  const fake = fakeQuery()
  const { s, h, events, hooks, parks } = newHarness()
  const driver = createClaudeDriver(s, { interactive: true, cwd: process.cwd(), ...spec }, h, {
    startQuery: fake.startQuery,
    drainGraceMs: GRACE_MS,
  })
  s.driver = driver
  driver.start()
  return { s, h, driver, fake, events, hooks, parks }
}

async function until(events, pred, what, timeoutMS = 2000) {
  const deadline = Date.now() + timeoutMS
  while (Date.now() < deadline) {
    if (pred(events)) return
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.fail(`timed out waiting for ${what}; got: ${events.map((e) => e.type).join(', ')}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const statuses = (events) => events.filter((e) => e.type === 'session.status').map((e) => e.payload)
const isInit = (e) => e.type === 'sdk.system' && e.payload.subtype === 'init'
const isNotification = (e) => e.type === 'sdk.system' && e.payload.subtype === 'task_notification'
// Node may fire a timer up to a millisecond early.
const assertWaitedGrace = (from, to, what) =>
  assert.ok(to.at - from.at >= GRACE_MS - 2, `${what} after ${Math.round(to.at - from.at)} ms, inside the ${GRACE_MS} ms grace`)
const isResult = (e) => e.type === 'sdk.result'

const init = { type: 'system', subtype: 'init', session_id: 'cli-1' }
const assistant = (text) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text }] } })
const result = { type: 'result', subtype: 'success', duration_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {} }

// A prompted turn that leaves one background shell running, ending idle
// with the count the CP defers run completion on.
async function turnLeavingBackgroundTask(driver, fake, events) {
  driver.queueMessage('start a poll in the background')
  fake.send(init)
  fake.send({ type: 'system', subtype: 'task_started', task_id: 'bg-1', description: 'poll' })
  fake.send(result)
  await until(events, (ev) => ev.some((e) => e.type === 'turn.completed'), 'the prompted turn to end')
  assert.deepEqual(statuses(events), [{ state: 'working' }, { state: 'idle', background_tasks: 1 }])
}

test('a turn the CLI starts on its own after a background task settles goes working and closes on its result (#1613)', async () => {
  const { s, driver, fake, events } = build()
  await turnLeavingBackgroundTask(driver, fake, events)
  const mark = events.length

  // The poll exits; the CLI settles the task, then wakes itself into a turn
  // to hand the notification to the model.
  fake.send({ type: 'system', subtype: 'task_updated', task_id: 'bg-1', patch: { status: 'completed' } })
  fake.send({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed' })
  fake.send(init)
  fake.send(assistant('the poll finished'))
  fake.send(result)
  await until(events, (ev) => ev.slice(mark).some((e) => e.type === 'turn.completed'), 'the self-started turn to end')

  const own = events.slice(mark)
  assert.deepEqual(statuses(own), [{ state: 'working' }, { state: 'idle', background_tasks: 0 }],
    'the turn goes working at its init and settles idle through setState, with no drain re-emit ahead of it')
  const started = own.find((e) => e.type === 'turn.started')
  assert.equal(started.turnId, 'turn-2', 'the self-started turn gets a fresh canonical turn')
  const initAt = own.findIndex(isInit)
  assert.ok(own.findIndex((e) => e.type === 'turn.started') < initAt, 'the turn opens before its init is emitted')
  for (const e of own.slice(initAt).filter((e) => e.type.startsWith('sdk.'))) {
    assert.equal(e.turnId, 'turn-2', `${e.type} must carry the self-started turn's id`)
  }
  assert.equal(own.find((e) => e.type === 'turn.completed').turnId, 'turn-2')
  assert.equal(s.state, 'idle')

  // The drain re-emit the settle armed was dropped when the turn started.
  const settled = events.length
  await sleep(GRACE_MS * 3)
  assert.deepEqual(events.slice(settled), [], 'nothing may be emitted after the turn settled')
  fake.end()
})

test('a settle no turn follows still re-announces idle with a zero count after the grace (#1251)', async () => {
  const { driver, fake, events } = build()
  await turnLeavingBackgroundTask(driver, fake, events)
  const mark = events.length

  fake.send({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed' })
  await until(events, (ev) => statuses(ev.slice(mark)).length === 1, 'the drain re-emit')
  const reemit = events.slice(mark).find((e) => e.type === 'session.status')
  assert.deepEqual(reemit.payload, { state: 'idle', background_tasks: 0 })
  assert.equal(reemit.turnId, null, 'the re-emit belongs to no turn')
  assertWaitedGrace(events.slice(mark).find(isNotification), reemit, 'the zero went out')
  fake.end()
})

test('a prompt consumed during the grace drops the drain re-emit (#1613)', async () => {
  const { driver, fake, events, hooks } = build()
  await turnLeavingBackgroundTask(driver, fake, events)
  const mark = events.length

  // The prompt lands right after the settle armed the re-emit, before its
  // grace can run out.
  hooks.push((e) => { if (isNotification(e)) driver.queueMessage('next') })
  fake.send({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed' })
  await until(events, (ev) => ev.slice(mark).some(isNotification), 'the settle')
  await sleep(GRACE_MS * 3)
  assert.deepEqual(statuses(events.slice(mark)), [{ state: 'working' }],
    'no idle may be announced under a live turn')
  fake.end()
})

test("a prompted turn's init does not open a second turn", async () => {
  const { driver, fake, events } = build()
  driver.queueMessage('hello')
  fake.send(init)
  fake.send(assistant('hi'))
  fake.send(result)
  await until(events, (ev) => ev.some(isResult) && ev.some((e) => e.type === 'turn.completed'), 'the turn to end')
  assert.equal(events.filter((e) => e.type === 'turn.started').length, 1)
  assert.deepEqual(statuses(events), [{ state: 'working' }, { state: 'idle', background_tasks: 0 }])
  assert.ok(events.filter((e) => e.type.startsWith('sdk.')).every((e) => e.turnId === 'turn-1'))
  fake.end()
})

test("a manual compaction's init leaves the session idle and opens no turn (#1553)", async () => {
  const { s, driver, fake, events } = build()
  const compacted = driver.compact({ instructions: 'keep the codeword' })
  await until(events, () => fake.prompts.length === 1, 'the compact command to reach the CLI')
  // The order of the #1601 trace: status before init before boundary.
  fake.send({ type: 'system', subtype: 'status', status: null, compact_result: 'success' })
  fake.send(init)
  fake.send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 10, post_tokens: 2 } })
  fake.send(result)
  await compacted
  await until(events, (ev) => ev.some(isInit), 'the init')
  assert.equal(s.state, 'idle')
  assert.deepEqual(statuses(events), [], 'a compaction flips no status')
  assert.equal(events.filter((e) => e.type === 'turn.started').length, 0, 'a compaction is not a turn')
  assert.equal(events.filter(isResult).length, 0, "the compact command's result is consumed")
  fake.end()
})

// A turn whose background task settles while the model writes its final
// reply: the notification reaches the CLI mid-turn, and the CLI starts a turn
// for it right after the result (seen on 2.1.280, 7 ms after the result).
async function turnWithMidTurnSettle(driver, fake, events) {
  driver.queueMessage('start a job in the background, then write a story')
  fake.send(init)
  fake.send({ type: 'system', subtype: 'task_started', task_id: 'bg-1', description: 'job' })
  fake.send({ type: 'system', subtype: 'task_updated', task_id: 'bg-1', patch: { status: 'completed' } })
  fake.send({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed' })
  fake.send(assistant('a story'))
  fake.send(result)
  await until(events, (ev) => ev.some((e) => e.type === 'turn.completed'), 'the turn to end')
  assert.deepEqual(statuses(events), [{ state: 'working' }, { state: 'idle', background_tasks: 1 }],
    'the undelivered notification is reported as live work, so the CP does not complete the run on this idle')
}

test('a notification that arrives mid-turn holds run completion for the turn the CLI starts for it (#1613)', async () => {
  const { driver, fake, events } = build()
  await turnWithMidTurnSettle(driver, fake, events)
  const mark = events.length

  fake.send(init)
  fake.send(assistant('noticed'))
  fake.send(result)
  await until(events, (ev) => ev.slice(mark).some((e) => e.type === 'turn.completed'), 'the self-started turn to end')
  assert.deepEqual(statuses(events.slice(mark)), [{ state: 'working' }, { state: 'idle', background_tasks: 0 }])
  const settled = events.length
  await sleep(GRACE_MS * 3)
  assert.deepEqual(events.slice(settled), [], 'the held zero was dropped when the turn started')
  fake.end()
})

test('a notification that arrives mid-turn with no turn after it releases the zero after the grace (#1613)', async () => {
  const { driver, fake, events } = build()
  await turnWithMidTurnSettle(driver, fake, events)
  const idle = events.findLast((e) => e.type === 'session.status')
  await until(events, (ev) => statuses(ev).length === 3, 'the drain re-emit')
  const reemit = events.findLast((e) => e.type === 'session.status')
  assert.deepEqual(reemit.payload, { state: 'idle', background_tasks: 0 })
  assertWaitedGrace(idle, reemit, 'the zero went out')
  fake.end()
})

// The same turn on a CLI that sends the level (#1712): the level confirms
// the shell; a foreground task's started edge, which the level never lists,
// does not count even though it has not settled by the result.
async function turnLeavingLevelTask(driver, fake, events) {
  driver.queueMessage('start a dev server in the background')
  fake.send(init)
  fake.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bg-1', task_type: 'local_bash', description: 'dev server' }] })
  fake.send({ type: 'system', subtype: 'task_started', task_id: 'bg-1', is_backgrounded: true })
  fake.send({ type: 'system', subtype: 'task_started', task_id: 'fg-1', is_backgrounded: false })
  fake.send(result)
  await until(events, (ev) => ev.some((e) => e.type === 'turn.completed'), 'the prompted turn to end')
  assert.deepEqual(statuses(events), [{ state: 'working' }, { state: 'idle', background_tasks: 1 }])
}

test('the level reports the background count at the end of a turn (#1712)', async () => {
  const { s, driver, fake, events } = build()
  await turnLeavingLevelTask(driver, fake, events)
  assert.equal(s.backgroundTasks.level, true)
  fake.end()
})

test("the ledger's level TTL follows the CLI's shell ceiling, including a raised one (#1712)", () => {
  const { s, fake } = build()
  assert.equal(s.backgroundTasks.levelTtlMs, levelTaskTtlMs(fake.options.env))
  assert.equal(levelTaskTtlMs(CLAUDE_SESSION_ENV), 25 * 60 * 60 * 1000, 'the 24 h default')
  fake.end()
  const raised = build({ env: { BASH_MAX_TIMEOUT_MS: String(48 * 60 * 60 * 1000) } })
  assert.equal(raised.s.backgroundTasks.levelTtlMs, 49 * 60 * 60 * 1000)
  raised.fake.end()
})

test('under the level, a task that settles mid-turn is still owed to the result (#1712, #1613)', async () => {
  const { driver, fake, events } = build()
  driver.queueMessage('start a job in the background, then write a story')
  fake.send(init)
  fake.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bg-1', task_type: 'local_bash', description: 'job' }] })
  fake.send({ type: 'system', subtype: 'task_started', task_id: 'bg-1', is_backgrounded: true })
  fake.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
  fake.send({ type: 'system', subtype: 'task_updated', task_id: 'bg-1', patch: { status: 'completed' } })
  fake.send({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed' })
  fake.send(assistant('a story'))
  fake.send(result)
  await until(events, (ev) => ev.some((e) => e.type === 'turn.completed'), 'the turn to end')
  assert.deepEqual(statuses(events), [{ state: 'working' }, { state: 'idle', background_tasks: 1 }],
    'live 0 + owed 1: the CP must not complete the run on this idle')
  const mark = events.length
  fake.send(init)
  fake.send(assistant('noticed'))
  fake.send(result)
  await until(events, (ev) => ev.slice(mark).some((e) => e.type === 'turn.completed'), 'the self-started turn to end')
  assert.deepEqual(statuses(events.slice(mark)), [{ state: 'working' }, { state: 'idle', background_tasks: 0 }])
  const settled = events.length
  await sleep(GRACE_MS * 3)
  assert.deepEqual(events.slice(settled), [], 'the held zero was dropped when the turn started')
  fake.end()
})

test('under the level, a live task and an owed one both hold the idle count (#1712, #1613)', async () => {
  const { driver, fake, events } = build()
  const lvl = (...ids) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map((id) => ({ task_id: id, task_type: 'local_bash', description: id })) })
  driver.queueMessage('start two background jobs')
  fake.send(init)
  fake.send(lvl('a', 'b'))
  fake.send(lvl('a'))
  fake.send({ type: 'system', subtype: 'task_notification', task_id: 'b', status: 'completed' })
  fake.send(result)
  await until(events, (ev) => ev.some((e) => e.type === 'turn.completed'), 'the turn to end')
  assert.deepEqual(statuses(events), [{ state: 'working' }, { state: 'idle', background_tasks: 2 }])
  const mark = events.length
  fake.send(init)
  fake.send(assistant('b finished'))
  fake.send(result)
  await until(events, (ev) => ev.slice(mark).some((e) => e.type === 'turn.completed'), 'the self-started turn to end')
  assert.deepEqual(statuses(events.slice(mark)), [{ state: 'working' }, { state: 'idle', background_tasks: 1 }])
  await sleep(GRACE_MS * 3)
  assert.equal(statuses(events.slice(mark)).length, 2, 'no zero while a is live')
  fake.end()
})

test('a level that drains while idle re-announces idle with a zero count after the grace (#1712)', async () => {
  const { driver, fake, events } = build()
  await turnLeavingLevelTask(driver, fake, events)
  const mark = events.length

  // 2.1.289 order on a kill: the level leads the settle edges.
  fake.send({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
  fake.send({ type: 'system', subtype: 'task_updated', task_id: 'bg-1', patch: { status: 'killed' } })
  fake.send({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'stopped' })
  await until(events, (ev) => statuses(ev.slice(mark)).length === 1, 'the drain re-emit')
  const own = events.slice(mark)
  const reemit = own.find((e) => e.type === 'session.status')
  assert.deepEqual(reemit.payload, { state: 'idle', background_tasks: 0 })
  const drained = own.find((e) => e.type === 'sdk.system' && e.payload.subtype === 'background_tasks_changed')
  assertWaitedGrace(drained, reemit, 'the zero went out')
  await sleep(GRACE_MS * 3)
  assert.equal(statuses(events.slice(mark)).length, 1, 'a single re-emit')
  fake.end()
})

test('an init while an interrupt drains opens no turn', async () => {
  // handleInterrupt retires the turn before the driver interrupts and clears
  // the drain only after the driver returns; an init inside that window is
  // the aborted turn's, and a result landing there skips the idle flip.
  const { s, driver, fake, events, hooks } = build()
  driver.queueMessage('go')
  fake.send(init)
  await until(events, (ev) => ev.some(isInit), 'the turn to start')
  hooks.push((e) => {
    if (e.type === 'session.status' && e.payload.state === 'idle') fake.send(init)
  })
  const draining = s.pusher.turns.startDraining('interrupted')
  await driver.interrupt()
  await until(events, (ev) => ev.filter(isInit).length === 2, 'the late init')
  s.pusher.turns.finishDraining(draining)
  assert.equal(s.state, 'idle')
  assert.deepEqual(statuses(events), [{ state: 'working' }, { state: 'idle', background_tasks: 0 }])
  assert.equal(events.filter((e) => e.type === 'turn.started').length, 1)
  fake.end()
})

test('sessions get the todo-tool and background-shell defaults; the VM env and the spec override them (#1698, #1702)', () => {
  process.env.ZWRM_CLAUDE_BIN = process.execPath
  // Hermetic: a host (or an agentd session running this suite) may export
  // these already.
  const keys = Object.keys(CLAUDE_SESSION_ENV)
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  for (const k of keys) delete process.env[k]
  process.env.BASH_MAX_TIMEOUT_MS = '3600000'
  try {
    const fake = fakeQuery()
    const { s, h } = newHarness()
    const spec = { interactive: true, cwd: process.cwd(), env: { CLAUDE_CODE_ENABLE_TASKS: '1' } }
    s.driver = createClaudeDriver(s, spec, h, { startQuery: fake.startQuery, drainGraceMs: GRACE_MS })
    s.driver.start()
    const env = fake.options.env
    assert.equal(env.CLAUDE_CODE_ENABLE_TODO_TOOLS, '1')
    assert.equal(env.CLAUDE_CODE_ENABLE_TASKS, '1', 'the session spec wins')
    assert.equal(env.BASH_MAX_TIMEOUT_MS, '3600000', 'the VM environment wins')
    assert.equal(env.ZWRM_CLAUDE_BIN, process.execPath, 'the VM environment still reaches the CLI')
    fake.end()
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
  assert.deepEqual(CLAUDE_SESSION_ENV, {
    CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
    CLAUDE_CODE_ENABLE_TASKS: '0',
    BASH_MAX_TIMEOUT_MS: '86400000',
  })
})

test('the first init without TodoWrite is logged once (#1698)', async () => {
  process.env.ZWRM_CLAUDE_BIN = process.execPath
  const fake = fakeQuery()
  const { s, h, events } = newHarness()
  const logs = []
  h.log = (...args) => logs.push(args.join(' '))
  s.driver = createClaudeDriver(s, { interactive: true, cwd: process.cwd() }, h, {
    startQuery: fake.startQuery,
    drainGraceMs: GRACE_MS,
  })
  s.driver.start()
  const bare = { type: 'system', subtype: 'init', session_id: 'sdk-1', claude_code_version: '9.9.9', tools: ['Bash', 'TaskCreate'] }
  fake.send(bare)
  fake.send({ ...bare })
  await until(events, (ev) => ev.filter(isInit).length === 2, 'both inits')
  assert.deepEqual(logs.filter((l) => l.includes('TodoWrite')), [
    "warning: claude 9.9.9 offers no TodoWrite tool; the session's todo list will stay empty",
  ])
  fake.end()
})

test('an init that offers TodoWrite logs nothing about it (#1698)', async () => {
  process.env.ZWRM_CLAUDE_BIN = process.execPath
  const fake = fakeQuery()
  const { s, h, events } = newHarness()
  const logs = []
  h.log = (...args) => logs.push(args.join(' '))
  s.driver = createClaudeDriver(s, { interactive: true, cwd: process.cwd() }, h, {
    startQuery: fake.startQuery,
    drainGraceMs: GRACE_MS,
  })
  s.driver.start()
  fake.send({ type: 'system', subtype: 'init', session_id: 'sdk-1', tools: ['Bash', 'TodoWrite'] })
  await until(events, (ev) => ev.some(isInit), 'the init')
  assert.equal(logs.filter((l) => l.includes('TodoWrite')).length, 0)
  fake.end()
})

test('every session, a resume included, runs on its own append, never a recorded one (#1832)', () => {
  process.env.ZWRM_CLAUDE_BIN = process.execPath
  for (const spec of [
    { interactive: true, cwd: process.cwd(), append_system_prompt: 'shared chat set-up', resume_sdk_session_id: 'sdk-alice' },
    { interactive: true, cwd: process.cwd() },
  ]) {
    const fake = fakeQuery()
    const { s, h } = newHarness()
    s.driver = createClaudeDriver(s, spec, h, { startQuery: fake.startQuery, drainGraceMs: GRACE_MS })
    s.driver.start()
    assert.equal(fake.options.systemPrompt.snapshot, false)
    assert.equal(fake.options.systemPrompt.append, spec.append_system_prompt)
    fake.end()
  }
})

test('an agent whose internet access is off is never offered the web tools; a question keeps its own rule', () => {
  for (const [spec, want] of [
    [{}, undefined],
    [{ web_off: true }, ['WebSearch', 'WebFetch']],
    [{ interactive: false }, ['AskUserQuestion']],
    [{ interactive: false, web_off: true }, ['AskUserQuestion', 'WebSearch', 'WebFetch']],
    [{ interactive: false, questions: true, web_off: true }, ['WebSearch', 'WebFetch']],
    [{ permission_mode: 'bypassPermissions', web_off: true }, ['WebSearch', 'WebFetch']],
  ]) {
    const { fake } = build(spec)
    assert.deepEqual(fake.options.disallowedTools, want, JSON.stringify(spec))
    fake.end()
  }
})

// What the CLI asks in every mode (#1950): an rm it can't resolve.
const rmCheck = {
  toolName: 'Bash',
  input: { command: 'cd ~/work/x && rm img/*' },
  opts: { toolUseID: 'toolu_rm', decisionReason: 'Dangerous rm operation on statically-unresolvable target: /home/agent/work/x/img/*' },
}
const question = { questions: [{ question: 'Which file?', header: 'File', options: [{ label: 'a', description: '' }, { label: 'b', description: '' }], multiSelect: false }] }
const requests = (events) => events.filter((e) => e.type === 'permission.request')

test("full access allows the CLI's own rm check without asking anyone (#1950)", async () => {
  for (const spec of [{}, { permission_mode: 'bypassPermissions' }, { interactive: false }]) {
    const { s, fake, events } = build(spec)
    const decision = await fake.options.canUseTool(rmCheck.toolName, rmCheck.input, rmCheck.opts)
    assert.equal(decision.behavior, 'allow')
    assert.equal(requests(events).length, 0)
    assert.equal(s.pending.size, 0)
    assert.notEqual(s.state, 'blocked')
    fake.end()
  }
})

// ---- platform tools (#803, #1911) --------------------------------------------

// platformTools reads the in-process platform server the driver mounted:
// its tool names, or null when there is none.
function platformTools(options) {
  const server = options.mcpServers?.platform
  if (!server) return null
  assert.equal(server.type, 'sdk', 'the platform server is the in-process one')
  return Object.keys(server.instance._registeredTools).sort()
}

test('the platform server follows the spec gate: runs sleep, task_waits waits, plain chats get none', async () => {
  for (const [spec, want] of [
    [{ interactive: false }, ['sleep', 'sleep_until']],
    [{ interactive: false, task_waits: true }, ['sleep', 'sleep_until', 'wait_for_task']],
    [{ interactive: true, task_waits: true }, ['wait_for_task']],
    [{ interactive: true }, null],
  ]) {
    const { fake } = build(spec)
    assert.deepEqual(platformTools(fake.options), want, JSON.stringify(spec))
    // The CLI is told never to ask about them, nor about reading its memories.
    assert.deepEqual(fake.options.allowedTools,
      [...(want || []).map((n) => `mcp__platform__${n}`), 'mcp__zwrm__search_memories', 'mcp__zwrm__read_memory'], JSON.stringify(spec))
    fake.end()
  }
})

test('full access still puts a question to the person (#1950)', async () => {
  const { s, fake, events } = build()
  fake.options.canUseTool('AskUserQuestion', question, { toolUseID: 'toolu_q' })
  await until(events, (ev) => requests(ev).length === 1, 'the question')
  assert.equal(requests(events)[0].payload.kind, 'question')
  assert.equal(s.state, 'blocked')
  assert.equal(s.pending.size, 1)
  fake.end()
})

test('ask mode puts the rm check to the person, with its reason (#1950)', async () => {
  const { s, fake, events } = build({ permission_mode: 'default' })
  fake.options.canUseTool(rmCheck.toolName, rmCheck.input, rmCheck.opts)
  await until(events, (ev) => requests(ev).length === 1, 'the request')
  assert.equal(requests(events)[0].payload.decision_reason, rmCheck.opts.decisionReason)
  assert.equal(s.state, 'blocked')
  fake.end()
})

test('the check follows a mode switch either way (#1950)', async () => {
  const { s, driver, fake, events } = build({ permission_mode: 'default' })
  await driver.setPermissionMode('bypassPermissions')
  assert.equal((await fake.options.canUseTool(rmCheck.toolName, rmCheck.input, rmCheck.opts)).behavior, 'allow')
  assert.equal(requests(events).length, 0)
  await driver.setPermissionMode('default')
  fake.options.canUseTool(rmCheck.toolName, rmCheck.input, rmCheck.opts)
  await until(events, (ev) => requests(ev).length === 1, 'the request after leaving full access')
  assert.equal(s.pending.size, 1)
  fake.end()
})

test('a run parks on a connector that asks first and allows the rm check (#1950)', async () => {
  const { h, fake, events } = build({ interactive: false, permission_mode: 'default', auto_approve: true, escalate_servers: ['crm'] })
  h.isEscalatedTool = (tool, servers) => servers.some((name) => tool.startsWith(`mcp__${name}__`))
  assert.equal((await fake.options.canUseTool(rmCheck.toolName, rmCheck.input, rmCheck.opts)).behavior, 'allow')
  assert.equal(requests(events).length, 0)
  fake.options.canUseTool('mcp__crm__send_mail', { to: 'a@example.com' }, { toolUseID: 'toolu_mcp' })
  await until(events, (ev) => requests(ev).length === 1, 'the connector request')
  assert.equal(requests(events)[0].payload.tool_name, 'mcp__crm__send_mail')
  fake.end()
})

test('full access still asks for a plan to approve and for a call an ask rule names (#1950)', async () => {
  const { fake, events } = build()
  fake.options.canUseTool('ExitPlanMode', { plan: 'do it' }, { toolUseID: 'toolu_plan' })
  const rule = { source: 'projectSettings', toolName: 'Bash', ruleContent: 'rm:*' }
  fake.options.canUseTool(rmCheck.toolName, rmCheck.input, { ...rmCheck.opts, matchedAskRule: rule })
  await until(events, (ev) => requests(ev).length === 2, 'both requests')
  assert.deepEqual(requests(events).map((e) => e.payload.tool_name), ['ExitPlanMode', 'Bash'])
  fake.end()
})

test('the mode the CLI reports counts, plan mode it entered on its own included (#1950)', async () => {
  const { fake, events } = build()
  fake.send({ ...init, permissionMode: 'plan' })
  await until(events, (ev) => ev.some(isInit), 'the init')
  fake.options.canUseTool(rmCheck.toolName, rmCheck.input, rmCheck.opts)
  await until(events, (ev) => requests(ev).length === 1, 'the request in plan mode')
  fake.send({ type: 'system', subtype: 'status', status: null, permissionMode: 'bypassPermissions', session_id: 'cli-1' })
  await until(events, (ev) => ev.some((e) => e.type === 'sdk.system' && e.payload.subtype === 'status'), 'the status')
  assert.equal((await fake.options.canUseTool(rmCheck.toolName, rmCheck.input, rmCheck.opts)).behavior, 'allow')
  fake.end()
})

test('leaving full access holds from the request on; a failed switch keeps the mode (#1950)', async () => {
  const { s, driver, fake, events } = build()
  let open
  fake.setModeGate = new Promise((resolve) => { open = resolve })
  const switching = driver.setPermissionMode('default')
  // The CLI's report of the mode it is leaving doesn't undo the request.
  fake.send({ ...init, permissionMode: 'bypassPermissions' })
  await until(events, (ev) => ev.some(isInit), 'the init')
  fake.options.canUseTool(rmCheck.toolName, rmCheck.input, rmCheck.opts)
  await until(events, (ev) => requests(ev).length === 1, 'the request while the switch is in flight')
  open()
  await switching
  fake.setModeGate = null
  await driver.setPermissionMode('bypassPermissions')
  fake.setModeError = new Error('mode refused')
  await assert.rejects(driver.setPermissionMode('default'), /mode refused/)
  assert.equal((await fake.options.canUseTool(rmCheck.toolName, rmCheck.input, rmCheck.opts)).behavior, 'allow')
  assert.equal(requests(events).length, 1)
  assert.equal(s.pending.size, 1)
  fake.end()
})

test('canUseTool waves wait_for_task through in Ask mode and still asks about connector tools', async () => {
  const { s, fake, events } = build({ interactive: true, task_waits: true, permission_mode: 'default' })
  const allowed = await fake.options.canUseTool('mcp__platform__wait_for_task', { id: 'task_abc' }, {})
  assert.deepEqual(allowed, { behavior: 'allow' })
  assert.equal(events.filter((e) => e.type === 'permission.request').length, 0, 'no person is asked to approve a wait')

  // A connector tool still asks.
  const asked = fake.options.canUseTool('mcp__github__create_issue', {}, {})
  await until(events, (ev) => ev.some((e) => e.type === 'permission.request'), 'the connector ask')
  const [[id, p]] = [...s.pending.entries()]
  s.pending.delete(id)
  p.resolve({ behavior: 'deny', message: 'no' })
  assert.equal((await asked).behavior, 'deny')
  fake.end()
})

test('a chat without task_waits does not get wait_for_task waved through', async () => {
  const { s, fake, events } = build({ interactive: true, permission_mode: 'default' })
  const decided = fake.options.canUseTool('mcp__platform__wait_for_task', { id: 'task_abc' }, {})
  await until(events, (ev) => ev.some((e) => e.type === 'permission.request'), 'the ask')
  const [[id, p]] = [...s.pending.entries()]
  s.pending.delete(id)
  p.resolve({ behavior: 'deny', message: 'no' })
  assert.equal((await decided).behavior, 'deny')
  fake.end()
})

test('the platform server runs wait_for_task through the shared dispatcher', async () => {
  const { fake, parks } = build({ interactive: true, task_waits: true })
  const registered = fake.options.mcpServers.platform.instance._registeredTools.wait_for_task
  const handler = registered.handler ?? registered.callback
  assert.equal(typeof handler, 'function')
  const r = await handler({ id: 'task_abc', timeout_seconds: 30 }, {})
  assert.match(r.content[0].text, /^Stopped waiting after 30s: the task is still running\./)
  // Absent timeout: the cap (this harness's 3600).
  await handler({ id: 'task_abc' }, {})
  assert.deepEqual(parks.map((p) => [p.kind, p.payload]), [
    ['task', { task_id: 'task_abc', seconds: 30 }],
    ['task', { task_id: 'task_abc', seconds: 3600 }],
  ])
  fake.end()
})

// A set-up change (#2004) restarts the harness in place: the old CLI goes
// quietly, the session does not.
test('retire winds the CLI down without ending the session (#2004)', async () => {
  const { s, driver, fake, events } = build()
  driver.queueMessage('hello')
  fake.send(init)
  fake.send(assistant('hi'))
  fake.send(result)
  await until(events, (ev) => ev.some((e) => e.type === 'turn.completed'), 'the turn to end')
  const mark = events.length

  let retired = false
  const done = driver.retire().then(() => { retired = true })
  await sleep(20)
  assert.equal(retired, false, 'retire waits for the CLI to exit')
  assert.equal(driver.queueMessage('too late'), false, 'a retiring CLI takes no more input')
  fake.end()
  await done
  assert.equal(s.state, 'idle', 'the session stays as it was')
  assert.deepEqual(events.slice(mark).map((e) => e.type), [], 'no session.ended, no status flip')
})

test('retire drops a drain re-emit the old CLI armed (#2004)', async () => {
  const { s, driver, fake, events } = build()
  await turnLeavingBackgroundTask(driver, fake, events)
  fake.send({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed' })
  await until(events, (ev) => ev.some(isNotification), 'the settle')
  const mark = events.length
  const done = driver.retire()
  fake.end()
  await done
  await sleep(GRACE_MS * 3)
  assert.deepEqual(events.slice(mark).map((e) => e.type), [],
    "the old CLI's zero must not reach the session the new one runs")
  assert.equal(s.state, 'idle')
})

test('beginEnd still ends the session: retire is the only quiet wind-down (#2004)', async () => {
  const { s, driver, fake, events } = build()
  driver.beginEnd()
  fake.end()
  await until(events, (ev) => ev.some((e) => e.type === 'session.ended'), 'session.ended')
  assert.equal(s.state, 'ended')
})

test('forceStop kills a CLI that will not leave, through the abort the SDK honours (#2004)', async () => {
  const { s, driver, fake, events } = build()
  assert.ok(fake.options.abortController instanceof AbortController, 'the query gets an abortController')
  const mark = events.length
  let retired = false
  const done = driver.retire().then(() => { retired = true })
  await sleep(20)
  assert.equal(retired, false, 'a CLI holding its input open for background agents keeps the retire waiting')
  driver.forceStop()
  assert.equal(fake.options.abortController.signal.aborted, true)
  fake.end() // the SDK ends the query once its child is gone
  await done
  assert.equal(s.state, 'idle')
  assert.deepEqual(events.slice(mark).map((e) => e.type), [], 'still no session.ended or session.error')
})

// An ended session whose CLI stays up for a background task: the daemon
// stops it as a set-up change does, then reports the end itself
// (session-end.mjs). The driver's part is to wind down quietly after beginEnd.
test('a CLI kept up by background work after beginEnd stops on retire and forceStop, quietly', async () => {
  const { s, driver, fake, events } = build()
  await turnLeavingBackgroundTask(driver, fake, events)
  driver.beginEnd()
  await sleep(20)
  assert.equal(s.state, 'idle', 'the background task keeps the CLI, and the session, up')
  const mark = events.length
  let retired = false
  const done = driver.retire().then(() => { retired = true })
  await sleep(20)
  assert.equal(retired, false)
  driver.forceStop()
  assert.equal(fake.options.abortController.signal.aborted, true)
  fake.end()
  await done
  assert.deepEqual(events.slice(mark).map((e) => e.type), [], 'no session.ended or session.error: the daemon sends the end')
})

test("after a compaction the context meter keeps the model's window, not the point Claude Code compacts at", async () => {
  const { driver, fake, events } = build()
  fake.contextUsage = { totalTokens: 12_000, maxTokens: 400_000, rawMaxTokens: 400_000 }
  driver.queueMessage('first')
  fake.send(init)
  fake.send({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 10, output_tokens: 90 } },
  })
  fake.send({ ...result, modelUsage: { 'claude-opus-5-5': { contextWindow: 1_000_000 } } })
  await until(events, (ev) => ev.some((e) => e.type === 'turn.completed'), 'the first turn to end')
  // A turn that made no call says nothing about the model in use.
  driver.queueMessage('second')
  fake.send({ ...result, modelUsage: { 'claude-haiku-5-5': { contextWindow: 200_000 } } })
  await until(events, (ev) => ev.filter((e) => e.type === 'turn.completed').length === 2, 'the second turn to end')
  const compacted = driver.compact({})
  await until(events, () => fake.prompts.length === 3, 'the compact command to reach the CLI')
  fake.send(init)
  fake.send({ type: 'system', subtype: 'status', status: null, compact_result: 'success' })
  fake.send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 10, post_tokens: 2 } })
  fake.send(result)
  await compacted
  await until(events, (ev) => ev.filter((e) => e.type === 'context.usage').length === 2, 'the reading')
  assert.deepEqual(events.filter((e) => e.type === 'context.usage').map((e) => e.payload), [{ tokens: 100, window: 1_000_000 }, { tokens: 12_000, window: 1_000_000 }])
  fake.end()
})

test("each turn's context usage is its own: a turn with no call reports none (#2095)", async () => {
  const { driver, fake, events } = build()
  const turnsDone = (n) => (ev) => ev.filter((e) => e.type === 'turn.completed').length >= n
  const readings = () => events.filter((e) => e.type === 'context.usage').map((e) => e.payload)
  const modelUsage = { 'claude-opus-5-5': { contextWindow: 200_000 } }

  driver.queueMessage('first')
  fake.send(init)
  fake.send({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 10, output_tokens: 90, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 900 } },
  })
  fake.send({ ...result, modelUsage })
  await until(events, turnsDone(1), 'the first turn to end')
  assert.deepEqual(readings(), [{ tokens: 41_000, window: 200_000 }])

  // A turn that ends before the model answers carries no new size.
  driver.queueMessage('second')
  fake.send({ ...result, subtype: 'error_during_execution', is_error: true, modelUsage })
  await until(events, turnsDone(2), 'the second turn to end')
  assert.deepEqual(readings(), [{ tokens: 41_000, window: 200_000 }])
  fake.end()
})

test('full access keeps asking for a tool an org rule names, and only that tool (#2135)', async () => {
  const { h, fake, events } = build({ permission_mode: 'bypassPermissions', escalate_servers: ['crm__send_mail'] })
  h.isEscalatedTool = (tool, servers) => servers.some((name) => tool === `mcp__${name}`)
  // The CLI asks this callback only outside bypass, and reports what it runs in.
  assert.equal(fake.options.permissionMode, 'default')
  fake.send({ ...init, permissionMode: 'default' })
  await until(events, (ev) => ev.some(isInit), 'the init')
  assert.equal((await fake.options.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'toolu_bash' })).behavior, 'allow')
  assert.equal((await fake.options.canUseTool('mcp__crm__read_mail', {}, { toolUseID: 'toolu_read' })).behavior, 'allow')
  assert.equal(requests(events).length, 0)
  fake.options.canUseTool('mcp__crm__send_mail', { to: 'a@example.com' }, { toolUseID: 'toolu_send' })
  await until(events, (ev) => requests(ev).length === 1, 'the request')
  assert.equal(requests(events)[0].payload.tool_name, 'mcp__crm__send_mail')
  fake.end()
})

test('leaving plan mode returns to full access with tools that ask (#2135)', async () => {
  const { h, fake, events } = build({ permission_mode: 'bypassPermissions', escalate_servers: ['crm__send_mail'] })
  h.isEscalatedTool = (tool, servers) => servers.some((name) => tool === `mcp__${name}`)
  const status = (permissionMode) => fake.send({ type: 'system', subtype: 'status', status: null, permissionMode, session_id: 'sdk' })
  fake.send({ ...init, permissionMode: 'default' })
  await until(events, (ev) => ev.some(isInit), 'the init')
  const statuses = (ev) => ev.filter((e) => e.type === 'sdk.system' && e.payload.subtype === 'status').length
  status('plan')
  await until(events, (ev) => statuses(ev) === 1, 'the plan status')
  fake.options.canUseTool(rmCheck.toolName, rmCheck.input, rmCheck.opts)
  await until(events, (ev) => requests(ev).length === 1, 'plan mode asking')
  status('default')
  await until(events, (ev) => statuses(ev) === 2, 'the status')
  assert.equal((await fake.options.canUseTool('Bash', { command: 'ls' }, { toolUseID: 'toolu_after' })).behavior, 'allow')
  fake.end()
})

const ERROR_RESULT = 'Claude Code returned an error result:'

test('a turn that ended with no usable reply reads as a session ending, with the raw text kept', () => {
  // The CLI writes this for aborted turns and for finished ones alike.
  for (const stop of ['stop_reason=tool_use', 'stop_reason=null', 'stop_reason=pause_turn']) {
    const c = classifyRunError(new Error(`${ERROR_RESULT} [ede_diagnostic] result_type=user last_content_type=n/a ${stop}`))
    assert.equal(c.cause, 'crashed')
    assert.equal(c.message, "The agent's session ended unexpectedly. See the session timeline for its last action.")
    assert.match(c.detail, /\[ede_diagnostic\] result_type=user/)
  }
})

test('errors the CLI adds after the diagnostic stay in the message', () => {
  const c = classifyRunError(new Error(`${ERROR_RESULT} [ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null; Error: Connection to MCP failed: 401; Error: second`))
  assert.equal(c.message, "The agent's session ended unexpectedly. Error: Connection to MCP failed: 401; Error: second")
  assert.doesNotMatch(c.message, /ede_diagnostic/)
})

test('any other error result keeps its own text, even one quoting the diagnostic', () => {
  for (const text of [`${ERROR_RESULT} API Error: 401 invalid x-api-key`, `${ERROR_RESULT} tool said [ede_diagnostic] somewhere`]) {
    const c = classifyRunError(new Error(text))
    assert.equal(c.cause, 'error')
    assert.equal(c.message, text)
  }
})

test('a kill the error names still reads as out of memory, ahead of the diagnostic', () => {
  const c = classifyRunError(new Error(`${ERROR_RESULT} [ede_diagnostic] result_type=user terminated by signal SIGKILL`))
  assert.equal(c.cause, 'oom')
})

// A session whose model requests go through the platform (#2169) can't ask
// api.anthropic.com about a domain before a fetch, so that check is off.
// Any other base URL, an org's own gateway included, changes nothing.
test('brokered model requests switch off the WebFetch preflight', () => {
  assert.deepEqual(brokeredModelSettings({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:9925/anthropic' }), { skipWebFetchPreflight: true })
  assert.deepEqual(brokeredModelSettings({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:9925/anthropic/' }), { skipWebFetchPreflight: true })
  for (const base of [undefined, '', 'https://api.anthropic.com', 'https://gateway.example.com/anthropic', 'http://127.0.0.1:9925/gateway', 'http://127.0.0.1.evil.example/anthropic']) {
    assert.equal(brokeredModelSettings({ ANTHROPIC_BASE_URL: base }), null, String(base))
  }
  assert.equal(brokeredModelSettings(null), null)
})

// Such a session's harness starts without what would take its model requests
// off the route, whatever put it into the daemon's environment, and with
// Claude Code's mark that the host chooses the provider. The harness's own
// credential stays. The daemon's own environment decides: a session's env
// can neither leave the route nor join it. A proxy never gets the requests
// meant for the broker. A session that talks to Anthropic itself is left
// alone.
test('brokered model requests start from an environment that keeps them on the route', () => {
  const daemon = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9925/anthropic' }
  const env = {
    ...daemon, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat', ANTHROPIC_API_KEY: 'sk-ant-api', ANTHROPIC_AUTH_TOKEN: 'tok',
    CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_SOMETHING_NEW: '1', ANTHROPIC_BEDROCK_BASE_URL: 'https://bedrock.example',
    ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a', ANTHROPIC_UNIX_SOCKET: '/tmp/s', CLAUDE_CODE_RUNNER_MODEL_SOCKET: '/tmp/r', _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: '1', PATH: '/usr/bin',
  }
  const kept = {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9925/anthropic', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat', ANTHROPIC_API_KEY: 'sk-ant-api', ANTHROPIC_AUTH_TOKEN: 'tok',
    PATH: '/usr/bin', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  }
  assert.deepEqual(brokeredModelEnv(env, daemon), kept)

  // What a session names for itself changes nothing.
  assert.deepEqual(brokeredModelEnv({
    ...env, ANTHROPIC_BASE_URL: 'https://gateway.example.com', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '', CLAUDE_CODE_USE_VERTEX: '1',
  }, daemon), kept)

  // An org's proxy keeps what it had and loses the broker.
  const proxied = brokeredModelEnv({ ...env, HTTPS_PROXY: 'http://proxy.corp:3128', NO_PROXY: 'corp.internal, localhost', no_proxy: '10.0.0.0/8' }, daemon)
  assert.equal(proxied.HTTPS_PROXY, 'http://proxy.corp:3128')
  assert.equal(proxied.NO_PROXY, 'corp.internal,localhost,10.0.0.0/8,127.0.0.1')
  assert.equal(proxied.no_proxy, proxied.NO_PROXY)

  const direct = { ANTHROPIC_API_KEY: 'sk-ant-api', CLAUDE_CODE_USE_BEDROCK: '1' }
  assert.equal(brokeredModelEnv(direct, {}), direct)
  // A session that names the broker in a VM that isn't on the route stays as it asked.
  const asked = { ...direct, ANTHROPIC_BASE_URL: 'http://127.0.0.1:9925/anthropic' }
  assert.equal(brokeredModelEnv(asked, { ANTHROPIC_API_KEY: 'sk-ant-api' }), asked)
})
