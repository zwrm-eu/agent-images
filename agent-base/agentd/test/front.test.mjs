// The daemon of an agent's own computer (#2830), for real: the front starts
// actual session processes, running the actual pi SDK and Claude Code, against a
// stand-in platform and a stand-in model provider.

import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect, createServer as createSocket } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dir, home } from './fixtures/own-home.mjs' // first: it sets $HOME
import { Front, sideBySide } from '../front.mjs'
import { HARNESS_LIMITS } from '../drivers/limits.mjs'
import { HARNESSES } from '../drivers/registry.mjs'
import { FakePlatform } from './fake-platform.mjs'

const TOKEN = 'daemon-token'
const DONE = new Set(['ended', 'error'])
let platform, anthropic
const fronts = []

before(async () => {
  platform = await new FakePlatform().start()
  platform.workspace = true
  anthropic = await fakeAnthropic()
  mkdirSync(join(home, '.pi/agent'), { recursive: true })
  writeFileSync(join(home, '.pi/agent/models.json'), platform.spec('x').hosted.pi_models)
  // Claude Code itself, as the SDK brings it along.
  const bundled = ['claude-agent-sdk-linux-x64', 'claude-agent-sdk-linux-arm64']
    .map((n) => fileURLToPath(new URL(`../node_modules/@anthropic-ai/${n}/claude`, import.meta.url))).find(existsSync)
  if (bundled) process.env.ZWRM_CLAUDE_BIN = bundled
  process.env.ANTHROPIC_BASE_URL = anthropic.url
  process.env.ANTHROPIC_API_KEY = 'test'
  process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
})
after(async () => {
  await Promise.all(fronts.map((f) => f.stop()))
  await platform.stop()
  anthropic.server.closeAllConnections()
  anthropic.server.close()
  rmSync(dir, { recursive: true, force: true })
})

// ---- what it stands on ----------------------------------------------------------

// A port below those the system hands out by itself, or another connection might
// take it before the daemon listens there.
const freePort = () => new Promise((resolve) => {
  const port = 20_000 + Math.floor(Math.random() * 12_000)
  const s = createSocket().once('error', () => resolve(freePort()))
  s.listen(port, '127.0.0.1', () => s.close(() => resolve(port)))
})

async function start(config = {}, opts = {}) {
  const port = await freePort()
  const front = new Front({ token: TOKEN, port, platform_url: platform.url, metadata_url: platform.url, machine_id: 'vm-1', ...config },
    { dir: mkdtempSync(join(dir, 'f')), brokerPort: 0, exit: (code) => { front.exited = code }, ...opts })
  fronts.push(front)
  await front.listen(port, '127.0.0.1')
  return { front, port, c: (method, path, body, token) => call(port, method, path, body, token) }
}

async function call(port, method, path, body, token = TOKEN) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, body: json, text }
}

// spec is a session on a computer: the platform's own without what a session
// host adds.
function spec(session, extra = {}) {
  const { hosted, ...rest } = platform.spec(session, extra)
  return rest
}

const claude = (session, extra = {}) => spec(session, { harness: 'claude', model: 'claude-test', permission_mode: 'default', mcp_servers: {}, ...extra })
const say = async (c, session, text) => {
  const r = await c('POST', `/v1/sessions/${session}/messages`, { text })
  assert.equal(r.status, 202, r.text)
}
const create = async (c, s) => {
  const r = await c('POST', '/v1/sessions', s)
  assert.equal(r.status, 201, r.text)
  return r
}
const health = async (c) => (await c('GET', '/healthz')).body
const processOf = (front, session) => front.sessions.get(session)
const answered = (body) => body.messages.some((m) => m.role === 'tool')
const lastOf = (session, type) => platform.of(session, type).at(-1)?.payload

// A model provider for Claude Code: `run: <command>` in the person's words has it
// call Bash once, anything else is answered with the words.
async function fakeAnthropic() {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    if (req.method !== 'POST' || !req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) return res.writeHead(404).end('{}')
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push(body)
    const last = body.messages.findLast((m) => m.role === 'user')
    const blocks = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content
    const result = blocks.find((b) => b.type === 'tool_result')
    const command = blocks.filter((b) => b.type === 'text').map((b) => b.text.match(/^run: (.*)$/m)?.[1]).find(Boolean)
    const tool = !result && command && body.tools?.some((t) => t.name === 'Bash')
    const text = result ? `It said ${JSON.stringify(result.content)}` : 'Hello from Claude.'
    const block = tool ? { type: 'tool_use', id: `toolu_${requests.length}`, name: 'Bash', input: {} } : { type: 'text', text: '' }
    const delta = tool ? { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: 'x' }) } : { type: 'text_delta', text }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const e of [
      { type: 'message_start', message: { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, requests, url: `http://127.0.0.1:${server.address().port}` }
}

// standIns starts processes without a harness, for what is the front's alone.
function standIns(env = {}) {
  const jail = sideBySide()
  jail.start = (slot) => spawn(process.execPath, [fileURLToPath(new URL('./fixtures/fake-session.mjs', import.meta.url))], {
    env: { ...process.env, ...env, ZWRM_AGENTD_CONFIG: `${slot.dir}/config.json` }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  return jail
}

const runs = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

// ---- one session, as ever -------------------------------------------------------

test('one session: the daemon answers as it always has', async () => {
  const { front, c } = await start()
  platform.reply = (body) => (answered(body) ? 'Done.' : 'Hello.')

  assert.equal((await c('GET', '/healthz', undefined, 'wrong')).status, 401)
  let h = await health(c)
  assert.deepEqual([h.ok, h.active_session, h.state, h.undeliverable_session, h.background_tasks, h.home_seed, h.desktop], [true, null, null, null, 0, 'clear', false])
  assert.deepEqual([h.sessions, h.max_sessions], [[], 1])
  for (const cap of ['files', 'park', 'reclaim', 'agent-identity', 'pi', 'codex', 'opencode', 'several-sessions']) assert.ok(h.caps.includes(cap), cap)
  assert.match(h.process, /^[0-9a-f-]{36}$/)
  assert.deepEqual((await c('GET', '/v1/sessions/one')).body, { error: 'no such session' })
  assert.deepEqual([(await c('GET', '/nothing')).status, (await c('GET', '/v1/sessions')).status], [404, 404])

  // What can't be a session is refused before anything is started for it, and
  // the process that said so takes the next.
  const first = [...front.slots]
  for (const [bad, why] of [
    ['{', 'invalid JSON body'], [{}, 'missing session_id'], [spec('one', { callback_url: 'x' }), 'invalid callback_url'],
    [spec('one', { harness: 'gemini' }), "this daemon build cannot host the 'gemini' harness (hosts: claude, pi, codex, opencode); the VM needs a current agent-base image"],
    [platform.spec('one'), 'this daemon runs on an agent computer and hosts no other conversations'],
  ]) {
    const r = await c('POST', '/v1/sessions', bad)
    assert.deepEqual([r.status, r.body], [400, { error: why }])
  }
  assert.deepEqual([...front.slots], first)

  const made = await create(c, spec('one'))
  assert.deepEqual(made.body, { session_id: 'one', state: 'idle' })
  assert.deepEqual([...front.slots], first, 'the process that was ready took it')
  await say(c, 'one', 'Hi')
  await platform.idle('one')
  h = await health(c)
  assert.deepEqual([h.active_session, h.state, h.background_tasks], ['one', 'idle', 0])
  assert.deepEqual(h.sessions, [{ id: 'one', state: 'idle', harness: 'pi', background_tasks: 0, process: h.process, undeliverable: false }])
  const seqs = platform.events.get('one').map((e) => e.seq)
  assert.deepEqual(seqs, seqs.toSorted((a, b) => a - b))

  // A second one, and the same again: the answer the control plane knows.
  for (const id of ['two', 'one']) {
    const r = await c('POST', '/v1/sessions', spec(id))
    assert.deepEqual([r.status, r.body], [409, { error: 'a session is already active', active_session: 'one' }])
  }
  // Also from a daemon that is full, a spec it can't take is refused as that.
  assert.equal((await c('POST', '/v1/sessions', {})).status, 400)

  assert.deepEqual((await c('POST', '/v1/sessions/one/end')).body, { ending: true })
  await platform.wait('the end', () => platform.of('one', 'session.ended').length === 1)
  h = await health(c)
  assert.deepEqual([h.active_session, h.state], [null, 'ended'])
  assert.equal((await c('GET', '/v1/sessions/one')).body.state, 'ended')
  assert.equal((await c('POST', '/v1/sessions/one/messages', { text: 'more' })).status, 409)

  await create(c, spec('two'))
  assert.equal((await c('GET', '/v1/sessions/one')).status, 404, 'the one before is gone with the next')
  h = await health(c)
  assert.deepEqual([h.active_session, h.sessions.map((s) => s.id)], ['two', ['two']])
  await platform.wait('its process to end', () => front.slots.size === 1)
})

test('what is about the computer needs no session and sees none', async () => {
  const { c } = await start()
  assert.deepEqual((await c('PUT', '/v1/files?path=notes/a.txt', 'some words')).body, { bytes_written: 10 })
  assert.equal(readFileSync(join(home, 'notes/a.txt'), 'utf8'), 'some words')
  assert.equal((await c('GET', '/v1/files?path=notes/a.txt')).text, 'some words')
  assert.deepEqual((await c('GET', '/v1/files?path=notes&list=true')).body.entries.map((e) => e.path), ['notes/a.txt'])
  assert.deepEqual([(await c('GET', '/v1/files?path=../x')).status, (await c('GET', '/v1/files?path=none')).status], [400, 404])
  assert.equal((await c('DELETE', '/v1/files?path=notes&recursive=true')).status, 200)
  assert.equal((await c('GET', '/desktop')).status, 200)
  assert.equal((await c('POST', '/desktop/start')).status, 409)
  assert.equal((await c('POST', '/v1/skills/fetch', { slug: 'x' })).status, 400)
})

test('the stable port is the front\'s, with the workspace\'s own identity', async () => {
  const { front, c } = await start({ max_sessions: 2 })
  await create(c, spec('port-a'))
  await create(c, spec('port-b'))
  const { token } = await (await fetch(`${front.broker.url}/token`)).json()
  assert.equal(token, 'zwai1.workspace')
  assert.equal(platform.identities.at(-1).session, '')
  assert.equal(front.broker.proxy, null, 'and no session\'s proxy, which is each process\'s own')
})

test('the desktop stream needs the daemon\'s token and a desktop', async () => {
  const { port } = await start()
  const upgrade = (token, path = '/desktop/vnc') => new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: zwrm-vnc\r\nAuthorization: Bearer ${token}\r\n\r\n`))
    let got = ''
    s.on('data', (d) => { got += d }).on('end', () => { s.destroy(); resolve(Number(got.split(' ')[1])) }).on('error', reject)
  })
  assert.deepEqual([await upgrade('wrong'), await upgrade(TOKEN, '/other'), await upgrade(TOKEN)], [401, 404, 409])
})

test('a full computer answers for every harness, whichever its session loaded', async () => {
  const { front, c } = await start()
  await create(c, spec('fa'))
  await c('POST', '/v1/sessions/fa/end')
  await platform.wait('its end', () => platform.of('fa', 'session.ended').length === 1)
  // This one's process loads pi alone.
  await create(c, spec('fb'))
  await platform.wait('the first process to end', () => front.slots.size === 1)
  const unnamed = claude('fc')
  delete unnamed.harness
  for (const s of [claude('fc'), unnamed, spec('fc', { harness: 'codex' }), spec('fc')]) {
    const r = await c('POST', '/v1/sessions', s)
    assert.deepEqual([r.status, r.body], [409, { error: 'a session is already active', active_session: 'fb' }])
  }
  // What no harness here can do is still said first.
  let r = await c('POST', '/v1/sessions', spec('fc', { harness: 'gemini' }))
  assert.deepEqual([r.status, r.body.error], [400, "this daemon build cannot host the 'gemini' harness (hosts: claude, pi, codex, opencode); the VM needs a current agent-base image"])
  r = await c('POST', '/v1/sessions', spec('fc', { harness: 'codex', permission_mode: 'plan' }))
  assert.deepEqual([r.status, r.body.error], [400, "the codex harness supports permission modes 'default' and 'bypassPermissions', not 'plan'"])
})

test('a harness told to stop is gone in the end, though another session began at once', async () => {
  const pidFile = join(dir, 'opencode.pid')
  let pid = 0
  process.env.ZWRM_OPENCODE_BIN = fileURLToPath(new URL('./fixtures/fake-opencode.mjs', import.meta.url))
  process.env.FAKE_OPENCODE_PID = pidFile
  try {
    const { front, c } = await start()
    await create(c, spec('oa', { harness: 'opencode' }))
    pid = Number(readFileSync(pidFile, 'utf8'))
    await c('POST', '/v1/sessions/oa/end')
    await platform.wait('its end', () => platform.of('oa', 'session.ended').length === 1)
    await create(c, spec('ob'))
    assert.ok(runs(pid), 'it does not mind being asked')
    assert.equal((await c('GET', '/v1/sessions/oa')).status, 404)
    await platform.wait('it to be killed', () => !runs(pid), 8000)
    await platform.wait('its process to end', () => front.slots.size === 1)
    platform.reply = () => 'Here.'
    await say(c, 'ob', 'Are you there?')
    await platform.idle('ob')
  } finally {
    if (pid && runs(pid)) process.kill(pid, 'SIGKILL')
    delete process.env.ZWRM_OPENCODE_BIN
    delete process.env.FAKE_OPENCODE_PID
  }
})

test('what a session left running on purpose outlives it and its process', async () => {
  const { front, c } = await start()
  const pidFile = join(dir, 'purpose.pid')
  platform.reply = (body) => (answered(body) ? 'Started.' : { tool: 'bash', args: { command: `nohup sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}` } })
  await create(c, spec('la1'))
  await say(c, 'la1', 'Start it')
  await platform.idle('la1')
  const pid = Number(readFileSync(pidFile, 'utf8'))
  try {
    await c('POST', '/v1/sessions/la1/end')
    await platform.wait('its end', () => platform.of('la1', 'session.ended').length === 1)
    await create(c, spec('la2'))
    await platform.wait('its process to end', () => front.slots.size === 1, 5000)
    assert.ok(runs(pid))
  } finally {
    process.kill(pid, 'SIGKILL')
  }
})

test('a session says what it holds beside its turns: a shell command, its output for the next prompt (#2860)', async () => {
  const { c } = await start()
  platform.reply = () => 'Seen.'
  await create(c, spec('ho'))
  const holds = async () => {
    const { control, pending_contexts, setup_pending, held_messages } = (await c('GET', '/v1/sessions/ho')).body
    return [control, pending_contexts, setup_pending, held_messages]
  }
  assert.deepEqual(await holds(), ['', 0, false, 0])
  const ran = c('POST', '/v1/sessions/ho/shell', { command: 'sleep 1; echo hi' })
  let during
  for (let i = 0; i < 40 && during?.[0] !== 'shell'; i++) {
    during = await holds()
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.deepEqual(during, ['shell', 0, false, 0])
  assert.equal((await ran).status, 200)
  assert.deepEqual(await holds(), ['', 1, false, 0])
  await say(c, 'ho', 'What did it say?')
  await platform.idle('ho')
  assert.deepEqual(await holds(), ['', 0, false, 0])
})

// ---- several --------------------------------------------------------------------

test('two pi sessions at once: environment, events, permissions, ends apart', async () => {
  const { front, c } = await start({ max_sessions: 2 })
  // Each asks before it runs a command that shows its own environment.
  platform.reply = (body) => (answered(body) ? 'Done.' : { tool: 'bash', args: { command: 'echo "I am $WHO on $ZWRM_CONNECTORS_URL"; sleep 0.2' } })
  await create(c, spec('pa', { env: { WHO: 'alice' }, permission_mode: 'default' }))
  await create(c, spec('pb', { env: { WHO: 'bob' }, permission_mode: 'default' }))
  assert.equal(new Set([...front.sessions.values()].map((s) => s.child.pid)).size, 2)

  // No third.
  const third = await c('POST', '/v1/sessions', spec('pc'))
  assert.deepEqual([third.status, third.body], [409, { error: 'a session is already active', active_session: 'pa' }])

  await Promise.all([say(c, 'pa', 'Who are you?'), say(c, 'pb', 'Who are you?')])
  const asked = {}
  for (const id of ['pa', 'pb']) asked[id] = (await platform.wait(`${id} to ask`, () => lastOf(id, 'permission.request'))).request_id
  let h = await health(c)
  assert.deepEqual(h.sessions.map((s) => [s.id, s.state, s.harness]), [['pa', 'blocked', 'pi'], ['pb', 'blocked', 'pi']])
  assert.deepEqual([h.active_session, h.state], ['pa', 'blocked'])
  assert.notEqual(h.sessions[0].process, h.sessions[1].process)

  // An answer reaches the session it names, and no other knows the question.
  assert.equal((await c('POST', `/v1/sessions/pb/permissions/${asked.pa}`, { behavior: 'allow' })).status, 404)
  assert.equal((await c('POST', `/v1/sessions/pb/permissions/${asked.pb}`, { behavior: 'allow' })).status, 200)
  await platform.idle('pb')
  assert.equal((await c('GET', '/v1/sessions/pa')).body.state, 'blocked')
  h = await health(c)
  assert.deepEqual(h.sessions.map((s) => s.state), ['blocked', 'idle'])
  assert.equal((await c('POST', `/v1/sessions/pa/permissions/${asked.pa}`, { behavior: 'allow' })).status, 200)
  await platform.idle('pa')

  const saw = (session) => JSON.stringify(platform.completions.filter((x) => x.session === session).at(-1).body.messages.filter((m) => m.role === 'tool'))
  assert.match(saw('pa'), /I am alice on http:\/\/127/)
  assert.match(saw('pb'), /I am bob on http:\/\/127/)
  assert.notEqual(saw('pa').match(/on (http\S+?)\\n/)[1], saw('pb').match(/on (http\S+?)\\n/)[1], 'each reaches connectors as itself')
  for (const id of ['pa', 'pb']) {
    const events = platform.events.get(id)
    assert.ok(events.every((e, i) => i === 0 || e.seq > events[i - 1].seq))
    assert.equal(platform.of(id, 'session.started')[0].payload.session_id, id)
    assert.equal(platform.of(id, 'permission.decision').length, 1)
  }

  // One ends: its place is free, the other goes on, and it still answers.
  const process = h.sessions[0].process
  await c('POST', '/v1/sessions/pa/end')
  await platform.wait('its process to end', () => front.slots.size === 1)
  assert.equal(platform.of('pa', 'session.ended').length, 1, 'its end was sent before')
  h = await health(c)
  assert.deepEqual(h.sessions.map((s) => [s.id, s.state, s.undeliverable]), [['pa', 'ended', false], ['pb', 'idle', false]])
  assert.deepEqual([h.active_session, h.state, h.undeliverable_session], ['pb', 'idle', null], 'the fields for one are the oldest that runs')
  assert.equal(h.sessions[0].process, process)
  assert.deepEqual([(await c('GET', '/v1/sessions/pa')).body.state, (await c('GET', '/v1/sessions/pa')).body.session_id], ['ended', 'pa'])
  assert.deepEqual([(await c('POST', '/v1/sessions/pa/end')).status, (await c('POST', '/v1/sessions/pa/messages', { text: 'x' })).status], [202, 409])
  await create(c, spec('pc'))
  await say(c, 'pb', 'Still there?')
  await platform.idle('pb', 2)
})

test('a session whose process dies is told as lost; the other goes on', async () => {
  const { front, c } = await start({ max_sessions: 2 })
  // Something it started is still running when the process goes.
  const pidFile = join(dir, 'left.pid')
  platform.reply = (body, session) => (session === 'da' && !answered(body) ? { tool: 'bash', args: { command: `echo $$ > ${pidFile}; sleep 60` } } : 'Fine.')
  await create(c, spec('da'))
  await create(c, spec('db'))
  await say(c, 'da', 'Work')
  await platform.wait('its command', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim())
  const left = Number(readFileSync(pidFile, 'utf8'))
  await platform.wait('the front to hear it works', () => processOf(front, 'da').said?.snapshot.state === 'working')
  processOf(front, 'da').child.kill('SIGKILL')
  await platform.wait('the process to be gone', () => front.slots.size === 1)
  assert.throws(() => process.kill(left, 0), 'what it left running ended with it')

  const h = await health(c)
  assert.deepEqual(h.sessions.map((s) => [s.id, s.state, s.undeliverable]), [['da', 'error', true], ['db', 'idle', false]])
  // What makes the control plane finalize the row: its end can never arrive.
  assert.deepEqual([h.active_session, h.undeliverable_session], ['db', 'da'])
  assert.equal((await c('GET', '/v1/sessions/da')).body.state, 'error')
  const r = await c('POST', '/v1/sessions/da/messages', { text: 'x' })
  assert.deepEqual([r.status, r.body], [409, { error: 'session is finished', state: 'error' }])
  assert.equal((await c('POST', '/v1/sessions/da/parks/p1/resolve', {})).status, 404)
  assert.equal((await c('POST', '/v1/sessions/da/permissions/p1', { behavior: 'deny' })).status, 404)

  await say(c, 'db', 'And you?')
  await platform.idle('db')
  await create(c, spec('dc'))
})

test('alone, a session whose process dies is lost and the computer takes another', async () => {
  const { front, c } = await start()
  await create(c, spec('alone'))
  processOf(front, 'alone').child.kill('SIGKILL')
  await platform.wait('the process to be gone', () => front.slots.size === 0)
  let h = await health(c)
  assert.deepEqual([h.ok, h.active_session, h.state, h.undeliverable_session], [true, null, 'error', 'alone'])
  await create(c, spec('alone-2'))
  h = await health(c)
  assert.deepEqual([h.active_session, h.undeliverable_session, h.sessions.length], ['alone-2', null, 1])
})

test('nothing starts beside a harness that can\'t be ended', async () => {
  const jail = sideBySide()
  const clean = jail.clean
  jail.clean = async (slot) => {
    if (slot.session !== 'stuck') return clean(slot)
    slot.stuck = true
    throw new Error('it would not end')
  }
  const { front, c } = await start({ max_sessions: 3 }, { jail })
  await create(c, spec('stuck'))
  await create(c, spec('beside'))
  processOf(front, 'stuck').child.kill('SIGKILL')
  await platform.wait('the process to be gone', () => front.slots.size === 1)
  assert.equal((await c('POST', '/v1/sessions', spec('later'))).status, 503)
  assert.equal(front.exited, undefined, 'the other session goes on')
  await c('POST', '/v1/sessions/beside/end')
  await platform.wait('the daemon to end', () => front.exited === 1)
})

test('one that doesn\'t answer holds up nobody else, alone it is the daemon', async () => {
  const { front, c } = await start({ max_sessions: 2 })
  await create(c, spec('sa'))
  await create(c, spec('sb'))
  const { pid } = processOf(front, 'sa').child
  process.kill(pid, 'SIGSTOP')
  try {
    const h = await health(c)
    assert.deepEqual(h.sessions.map((s) => [s.id, s.state, s.unresponsive]), [['sa', 'idle', true], ['sb', 'idle', undefined]])
    await say(c, 'sb', 'Hello?')
    await platform.idle('sb')
  } finally {
    process.kill(pid, 'SIGCONT')
  }
  assert.equal((await health(c)).sessions[0].unresponsive, undefined)
})

test('a finished session keeps its process until the control plane has its end', async () => {
  const { front, c } = await start({ max_sessions: 2 })
  platform.holdEvents = new Set(['late'])
  await create(c, spec('late'))
  await create(c, spec('other'))
  await c('POST', '/v1/sessions/late/end')
  await platform.wait('its end', () => DONE.has(processOf(front, 'late').said?.snapshot.state))
  await new Promise((r) => setTimeout(r, 700))
  assert.equal(front.slots.size, 2)
  // Its place is free already.
  await create(c, spec('next'))
  platform.holdEvents = null
  await platform.wait('the end to arrive', () => platform.of('late', 'session.ended').length === 1, 20_000)
  await platform.wait('its process to end', () => front.slots.size === 2)
})

test('health goes by who ended last, not by who began last', async () => {
  const { front, c } = await start({ max_sessions: 3 })
  for (const id of ['ea', 'eb', 'ec']) await create(c, spec(id))
  const die = async (id) => {
    const slot = processOf(front, id)
    slot.child.kill('SIGKILL')
    await platform.wait(`${id} to be gone`, () => !front.slots.has(slot))
  }
  const single = async () => { const h = await health(c); return [h.active_session, h.state, h.undeliverable_session] }
  await die('eb')
  await die('ea')
  assert.deepEqual(await single(), ['ec', 'idle', 'ea'], 'the one lost last')
  await c('POST', '/v1/sessions/ec/end')
  await platform.wait('its end', () => platform.of('ec', 'session.ended').length === 1)
  assert.deepEqual(await single(), [null, 'ended', 'ea'])
  const { c: two, front: other } = await start({ max_sessions: 2 })
  await create(two, spec('ed'))
  await create(two, spec('ee'))
  await two('POST', '/v1/sessions/ee/end')
  await platform.wait('its end', () => platform.of('ee', 'session.ended').length === 1)
  processOf(other, 'ed').child.kill('SIGKILL')
  await platform.wait('it to be gone', () => other.live().length === 0 && other.finished.has('ed'))
  const h = await health(two)
  assert.deepEqual([h.active_session, h.state, h.undeliverable_session], [null, 'error', 'ed'])
})

test('of finished sessions whose events don\'t arrive only so many wait in a process', async () => {
  const { front, c } = await start({ max_sessions: 2 })
  const ids = [1, 2, 3, 4, 5, 6].map((n) => `u${n}`)
  platform.holdEvents = new Set(ids)
  for (const id of ids) {
    await create(c, spec(id))
    await c('POST', `/v1/sessions/${id}/end`)
    await platform.wait(`${id} to end`, () => DONE.has(processOf(front, id)?.said?.snapshot.state))
  }
  // While it tries a last time, the front answers for it.
  assert.deepEqual([(await c('GET', '/v1/sessions/u2')).body.state, (await health(c)).sessions[1].unresponsive], ['ended', undefined])
  await platform.wait('the oldest to be let go', () => front.slots.size === 4, 15_000)
  const { sessions, undeliverable_session: lost } = await health(c)
  assert.deepEqual(sessions.map((s) => [s.id, s.state, s.undeliverable, s.dropped_events > 0]),
    ids.map((id, i) => [id, 'ended', i < 2, i < 2]))
  assert.equal(lost, 'u2')
  platform.holdEvents = null
  for (const id of ids.slice(2)) await platform.wait(`${id}'s end to arrive`, () => platform.of(id, 'session.ended').length === 1, 30_000)
})

test('two creates at once never take the same place', async () => {
  const { front, c } = await start({ max_sessions: 2 })
  const made = await Promise.all(['ra', 'rb', 'rc', 'ra'].map((id) => c('POST', '/v1/sessions', spec(id))))
  assert.equal(made.filter((r) => r.status === 201).length, 2, JSON.stringify(made.map((r) => r.body)))
  for (const r of made) if (r.status !== 201) assert.deepEqual([r.status, r.body.error, r.body.active_session], [409, 'a session is already active', null])
  assert.equal(front.sessions.size, 2)
})

test('a session that fails to start frees its place and says why', async () => {
  const { front, c } = await start({ max_sessions: 2 })
  await create(c, spec('good'))
  const r = await c('POST', '/v1/sessions', spec('bad', { model: 'test/unknown' }))
  assert.ok(r.status >= 400 && r.status !== 409, r.text)
  assert.match(r.body.error, /failed to start session/)
  assert.equal((await c('GET', '/v1/sessions/bad')).status, 404)
  await create(c, spec('bad'))
  assert.equal(front.live().length, 2)
})

test('claude and pi side by side, each with its own questions', { skip: process.getuid() === 0 && 'Claude Code does not run as root' }, async () => {
  assert.ok(process.env.ZWRM_CLAUDE_BIN, 'the SDK brings Claude Code along')
  const { c } = await start({ max_sessions: 3 })
  platform.reply = () => 'Hello from pi.'
  await Promise.all([create(c, claude('ca', { env: { WHO: 'ada' } })), create(c, claude('cb', { env: { WHO: 'ben' } })), create(c, spec('cp'))])
  await Promise.all([say(c, 'ca', 'run: touch ca-$WHO && echo made-by-$WHO'), say(c, 'cb', 'run: touch cb-$WHO && echo made-by-$WHO'), say(c, 'cp', 'Hi')])
  await platform.idle('cp')
  for (const id of ['ca', 'cb']) {
    const { request_id: request } = await platform.wait(`${id} to ask`, () => lastOf(id, 'permission.request'), 30_000)
    assert.equal((await c('GET', `/v1/sessions/${id === 'ca' ? 'cb' : 'ca'}`)).body.pending_permissions.some((p) => p.request_id === request), false)
    const r = await c('POST', `/v1/sessions/${id}/permissions/${request}`, { behavior: 'allow' })
    assert.equal(r.status, 200, r.text)
  }
  for (const [id, who] of [['ca', 'ada'], ['cb', 'ben']]) {
    await platform.wait(`${id} to answer`, () => platform.of(id, 'sdk.result').length === 1, 30_000)
    assert.match(lastOf(id, 'sdk.result').result, new RegExp(`made-by-${who}`))
  }
  const ids = ['ca', 'cb'].map((id) => platform.of(id, 'sdk.system')[0].payload.session_id)
  assert.notEqual(ids[0], ids[1], 'two transcripts')
  assert.deepEqual((await health(c)).sessions.map((s) => s.harness).sort(), ['claude', 'claude', 'pi'])
})

test('a wait ends for the session it belongs to', async () => {
  const { c } = await start({ max_sessions: 2 })
  platform.reply = (body) => (answered(body) ? 'Awake.' : { tool: 'sleep', args: { seconds: 3000 } })
  await create(c, spec('wa', { interactive: false }))
  await create(c, spec('wb', { interactive: false }))
  await Promise.all([say(c, 'wa', 'Wait'), say(c, 'wb', 'Wait')])
  const parks = {}
  for (const id of ['wa', 'wb']) parks[id] = (await platform.wait(`${id} to wait`, () => lastOf(id, 'park.request'))).park_id
  assert.equal((await c('POST', `/v1/sessions/wa/parks/${parks.wb}/resolve`, {})).status, 404)
  assert.equal((await c('POST', `/v1/sessions/wb/parks/${parks.wb}/resolve`, {})).status, 200)
  await platform.idle('wb')
  assert.equal((await c('GET', '/v1/sessions/wa')).body.state, 'blocked')
})

// A VM asleep is every process stopped at once and gone on with later, with
// the time in between missing (vm/ snapshots). A freeze is the nearest to it
// here: sockets, promises and timers have to be good afterwards.
test('sessions that wait survive the computer being asleep', async () => {
  const port = await freePort()
  const config = join(dir, 'sleep.json')
  writeFileSync(config, JSON.stringify({ token: TOKEN, port, platform_url: platform.url, metadata_url: platform.url, machine_id: 'vm-1', max_sessions: 2 }))
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/front-main.mjs', import.meta.url))], { env: { ...process.env, TMPDIR: dir, ZWRM_AGENTD_CONFIG: config }, stdio: ['ignore', 'pipe', 'inherit'] })
  let output = ''
  child.stdout.on('data', (d) => { output += d })
  const c = (method, path, body) => call(port, method, path, body)
  await platform.wait('the daemon', () => output.includes('listening on'), 20_000)
  platform.reply = (body) => (answered(body) ? 'Awake.' : { tool: 'sleep', args: { seconds: 3000 } })
  await create(c, spec('za', { interactive: false }))
  await create(c, spec('zb'))
  await say(c, 'za', 'Wait')
  const { park_id: park } = await platform.wait('it to wait', () => lastOf('za', 'park.request'))

  const pids = [child.pid, ...execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).trim().split('\n').map(Number)]
  assert.equal(pids.length, 3)
  for (const pid of pids) process.kill(pid, 'SIGSTOP')
  await new Promise((r) => setTimeout(r, 4000))
  for (const pid of pids) process.kill(pid, 'SIGCONT')

  assert.deepEqual((await health(c)).sessions.map((s) => [s.id, s.state]), [['za', 'blocked'], ['zb', 'idle']])
  assert.equal((await c('POST', `/v1/sessions/za/parks/${park}/resolve`, {})).status, 200)
  await platform.idle('za')
  platform.reply = () => 'Here.'
  await say(c, 'zb', 'You too?')
  await platform.idle('zb')

  // Every line of a session's process says whose it is.
  assert.match(output, /^\[\d+ za\] /m)
  assert.match(output, /^\[\d+ zb\] /m)
  // Told to stop, it ends both in order, and nothing of it stays.
  child.kill('SIGTERM')
  const code = await new Promise((r) => child.once('exit', r))
  assert.equal(code, 0)
  for (const id of ['za', 'zb']) assert.equal(platform.of(id, 'session.ended').length, 1, id)
  for (const pid of pids) assert.throws(() => process.kill(pid, 0))
})

test('without the front a session\'s process ends too', async () => {
  const port = await freePort()
  const config = join(dir, 'gone.json')
  writeFileSync(config, JSON.stringify({ token: TOKEN, port, platform_url: platform.url, metadata_url: platform.url, machine_id: 'vm-1' }))
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/front-main.mjs', import.meta.url))], { env: { ...process.env, TMPDIR: dir, ZWRM_AGENTD_CONFIG: config }, stdio: ['ignore', 'pipe', 'inherit'] })
  let output = ''
  child.stdout.on('data', (d) => { output += d })
  await platform.wait('the daemon', () => output.includes('listening on'), 20_000)
  await create((...a) => call(port, ...a), spec('orphan'))
  const [pid] = execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).trim().split('\n').map(Number)
  child.kill('SIGKILL')
  await platform.wait('its end', () => platform.of('orphan', 'session.ended').length === 1)
  await platform.wait('it to be gone', () => { try { process.kill(pid, 0); return false } catch { return true } })
})

// ---- which harness may ----------------------------------------------------------

test('every harness has a limit, and codex and opencode one session each', () => {
  assert.deepEqual(Object.keys(HARNESS_LIMITS).sort(), [...HARNESSES].sort())
  assert.deepEqual([HARNESS_LIMITS.codex.max, HARNESS_LIMITS.opencode.max], [1, 1])
})

test('a harness kept at one refuses a second session itself, whatever the spec allows', async () => {
  const { front, c } = await start({ max_sessions: 4 }, { limits: { ...HARNESS_LIMITS, pi: { max: 1, why: 'only one, because' } } })
  assert.deepEqual((await health(c)).harness_limits, { claude: 4, pi: 1, codex: 1, opencode: 1 })
  await create(c, spec('la'))
  const r = await c('POST', '/v1/sessions', spec('lb'))
  assert.deepEqual([r.status, r.body], [409, { error: 'only one, because', active_session: 'la' }])
  assert.equal(front.slots.size, 1, 'and starts nothing for it')
  const { c: one } = await start()
  assert.deepEqual((await health(one)).harness_limits, { claude: 1, pi: 1, codex: 1, opencode: 1 })
})

test('two first sessions at once of a harness kept at one: only one begins', async () => {
  for (const harness of ['codex', 'opencode']) {
    const { front, c } = await start({ max_sessions: 3 }, { jail: standIns({ FAKE_DELAY_MS: '300' }) })
    const made = await Promise.all([1, 2].map((n) => c('POST', '/v1/sessions', spec(`${harness}-${n}`, { harness }))))
    const [won, lost] = made.toSorted((a, b) => a.status - b.status)
    assert.equal(won.status, 201)
    assert.deepEqual([lost.status, lost.body], [409, { error: HARNESS_LIMITS[harness].why, active_session: null }])
    assert.equal(front.live().length, 1)
    // Another harness is free to go on beside it.
    await create(c, spec(`${harness}-pi`))
  }
})

test('a create that fails gives back its harness', async () => {
  const { c } = await start({ max_sessions: 2 }, { limits: { ...HARNESS_LIMITS, pi: { max: 1, why: 'only one' } } })
  assert.match((await c('POST', '/v1/sessions', spec('bad-1', { model: 'test/unknown' }))).body.error, /failed to start session/)
  await create(c, spec('good-1'))
})

test('at the computer\'s limit too, a harness kept at one says why', async () => {
  const { c } = await start({ max_sessions: 2 }, { jail: standIns() })
  await create(c, spec('xa'))
  await create(c, spec('xb', { harness: 'codex' }))
  let r = await c('POST', '/v1/sessions', spec('xc', { harness: 'codex' }))
  assert.deepEqual([r.status, r.body], [409, { error: HARNESS_LIMITS.codex.why, active_session: 'xb' }])
  r = await c('POST', '/v1/sessions', spec('xc'))
  assert.deepEqual([r.status, r.body], [409, { error: 'a session is already active', active_session: 'xa' }])
  // Where one runs at a time there is no second harness to speak of.
  const { c: one } = await start({}, { jail: standIns() })
  await create(one, spec('xd', { harness: 'codex' }))
  assert.equal((await one('POST', '/v1/sessions', spec('xe', { harness: 'codex' }))).body.error, 'a session is already active')
})

// ---- one conversation, one writer -------------------------------------------------

test('a conversation another session writes is not gone on with', async () => {
  const { front, c } = await start({ max_sessions: 3 })
  platform.reply = () => 'Noted.'
  await create(c, spec('ka'))
  await say(c, 'ka', 'One')
  await platform.idle('ka')
  const { sdk_session_id: file } = (await c('GET', '/v1/sessions/ka')).body
  assert.match(file, /\.jsonl$/)
  const taken = { error: 'another session on this computer is still writing that conversation', active_session: 'ka' }
  for (const handle of [file, file.replace('/sessions/', '/sessions/../sessions/')]) {
    const r = await c('POST', '/v1/sessions', spec('kb', { resume_sdk_session_id: handle }))
    assert.deepEqual([r.status, r.body], [409, taken])
  }
  assert.equal(front.live().length, 1)
  await create(c, spec('kc'))
  // Once its writer is gone, one goes on with it, however many ask at once.
  await c('POST', '/v1/sessions/ka/end')
  await platform.wait('the end', () => platform.of('ka', 'session.ended').length === 1)
  const made = await Promise.all(['kd', 'ke'].map((id) => c('POST', '/v1/sessions', spec(id, { resume_sdk_session_id: file }))))
  assert.deepEqual(made.map((r) => r.status).sort(), [201, 409])
  // A writer that died is gone as well.
  const [writer] = front.live().filter((s) => s.session !== 'kc')
  writer.child.kill('SIGKILL')
  await platform.wait('it to be gone', () => front.slots.size === 1 || !front.slots.has(writer))
  await create(c, spec('kf', { resume_sdk_session_id: file }))
})

test('claude\'s conversations have one writer each, too', async () => {
  const { c } = await start({ max_sessions: 3 }, { jail: standIns() })
  await create(c, claude('ma', { resume_sdk_session_id: 'conversation-1' }))
  const r = await c('POST', '/v1/sessions', claude('mb', { resume_sdk_session_id: 'conversation-1' }))
  assert.deepEqual([r.status, r.body.active_session], [409, 'ma'])
  await create(c, claude('mb', { resume_sdk_session_id: 'conversation-2' }))
})

// ---- a harness's own tools ------------------------------------------------------

test('a tool call from a harness reaches the session whose bearer it carries', async () => {
  const { c } = await start({ max_sessions: 2 }, { jail: standIns() })
  await create(c, spec('ta'))
  await create(c, spec('tb'))
  const r = await c('POST', '/v1/platform-tools/sleep', { seconds: 1 }, 'tools-of-tb')
  assert.deepEqual([r.status, r.body], [200, { session: 'tb', path: '/v1/platform-tools/sleep', body: '{"seconds":1}' }])
  assert.equal((await c('POST', '/v1/platform-tools/sleep', {}, 'tools-of-ta')).body.session, 'ta')
  assert.equal((await c('POST', '/v1/platform-tools/sleep', {}, 'nobody')).status, 401)
  assert.equal((await c('POST', '/v1/platform-tools/sleep', {})).status, 401, 'the daemon\'s token is no session\'s')
})

test('a tool call is asked for its bearer before its body is read', async () => {
  const { c } = await start({}, { jail: standIns() })
  await create(c, spec('big'))
  const big = JSON.stringify({ text: 'x'.repeat(1024 * 1024) })
  const wrong = await c('POST', '/v1/platform-tools/sleep', big, 'nobody')
  assert.deepEqual([wrong.status, wrong.body], [401, { error: 'unauthorized' }])
  const right = await c('POST', '/v1/platform-tools/sleep', big, 'tools-of-big')
  assert.deepEqual([right.status, right.body], [400, { error: 'body too large' }])
})

test('a session that hangs holds up no other\'s tools, no create and no health', async () => {
  const { front, c } = await start({ max_sessions: 3 }, { jail: standIns() })
  for (const id of ['ha', 'hb', 'hc']) await create(c, spec(id))
  const stopped = ['ha', 'hb'].map((id) => processOf(front, id).child.pid)
  for (const pid of stopped) process.kill(pid, 'SIGSTOP')
  const timed = async (what) => { const at = Date.now(); return [await what(), Date.now() - at] }
  try {
    const [tool, toolMs] = await timed(() => c('POST', '/v1/platform-tools/sleep', {}, 'tools-of-hc'))
    assert.equal(tool.body.session, 'hc')
    assert.ok(toolMs < 1000, `${toolMs} ms`)
    // The control plane waits 3 s for how much is still running.
    const [h, healthMs] = await timed(() => health(c))
    assert.ok(healthMs < 2500, `${healthMs} ms`)
    assert.deepEqual(h.sessions.map((s) => [s.id, s.unresponsive]), [['ha', true], ['hb', true], ['hc', undefined]])
    const [full, fullMs] = await timed(() => c('POST', '/v1/sessions', spec('hd')))
    assert.deepEqual([full.status, full.body.active_session], [409, 'ha'])
    assert.ok(fullMs < 2500, `${fullMs} ms`)
    // Also when it is the only one left.
    await c('POST', '/v1/platform-tools/sleep', {}, 'tools-of-hc')
    processOf(front, 'hb').child.kill('SIGKILL')
    processOf(front, 'hc').child.kill('SIGKILL')
    await platform.wait('both to be gone', () => front.slots.size === 1)
    const [one, oneMs] = await timed(() => health(c))
    assert.equal(one.sessions.find((s) => s.id === 'ha').unresponsive, true)
    assert.ok(oneMs < 2500, `${oneMs} ms`)
  } finally {
    for (const pid of stopped) if (runs(pid)) process.kill(pid, 'SIGCONT')
  }
})

test('nothing of a process stays on disk', async () => {
  const { front, c } = await start()
  await create(c, spec('disk'))
  await platform.wait('the config to be gone', () => readdirSync(front.dir).length === 0)
})
