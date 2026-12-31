// The session host and its processes (#2474), for real but for the
// confinement (session-host-confined.test.mjs): the supervisor starts actual
// daemon processes running the actual pi SDK, against a stand-in platform.

import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionHost, bootedAs, unconfined } from '../session-host.mjs'
import { FakePlatform } from './fake-platform.mjs'
import { TOOL_CALL_META } from '../drivers/mcp-bridge.mjs'

const TOKEN = 'host-token'
let platform, dir
const hosts = []

before(async () => {
  platform = await new FakePlatform().start()
  dir = mkdtempSync(join(tmpdir(), 'zsh-'))
})
after(async () => {
  await Promise.all(hosts.map((h) => h.close()))
  await platform.stop()
  rmSync(dir, { recursive: true, force: true })
})

async function startHost(config = {}, opts = {}) {
  const host = new SessionHost({
    token: TOKEN, platform_url: platform.url, metadata_url: platform.url, machine_id: 'host-1',
    max_sessions: 10, spare: 1, idle_seconds: 60, wait_seconds: 60, ...config,
  }, { dir: mkdtempSync(join(dir, 'h')), jail: unconfined(), freeMB: () => 10_000, totalMB: 4096, ...opts })
  hosts.push(host)
  const port = await host.listen(0, '127.0.0.1')
  return { host, call: (method, path, body, token = TOKEN) => call(port, method, path, body, token) }
}

async function call(port, method, path, body, token) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

const say = (c, session, text) => c('POST', `/s/${session}/v1/sessions/${session}/messages`, { text })
const texts = (body) => body.messages
  .filter((m) => m.role !== 'system' && m.role !== 'developer')
  .map((m) => `${m.role}: ${typeof m.content === 'string' ? m.content : (m.content || []).map((c) => c.text).join('')}`)

test('a conversation is answered, its process ends, and the next message goes on in a new one', async () => {
  const { host, call: c } = await startHost({ idle_seconds: 1 })
  platform.reply = (body) => `Answer ${body.messages.filter((m) => m.role === 'user').length}.`

  let r = await c('POST', '/s/s1/v1/sessions', platform.spec('s1'))
  assert.equal(r.status, 201, JSON.stringify(r.body))
  r = await say(c, 's1', 'First question')
  assert.equal(r.status, 202)
  await platform.idle('s1')
  assert.equal(platform.of('s1', 'sdk.result')[0].payload.result, 'Answer 1.')
  assert.equal(platform.of('s1', 'sdk.system')[0].payload.session_id, 'transcript')
  // Saved by the time the turn is reported finished.
  const stored = platform.transcripts.get('s1')
  assert.match(stored.join('\n'), /First question/)
  assert.match(stored.join('\n'), /Answer 1\./)

  await platform.wait('the process to end', () => host.sessions.size === 0)
  r = await say(c, 's1', 'Second question')
  assert.equal(r.status, 410, 'a message to a process that is gone says so')
  assert.equal(platform.of('s1', 'session.ended').length, 0, 'the conversation did not end with it')

  const last = Math.max(...platform.events.get('s1').map((e) => e.seq))
  const cost = platform.of('s1', 'sdk.result')[0].payload.total_cost_usd
  assert.ok(cost > 0)
  r = await c('POST', '/s/s1/v1/sessions', platform.spec('s1', {
    resume_sdk_session_id: 'transcript', hosted: { continued: true, start_seq: last + 1000, session_cost_usd: cost },
  }))
  assert.equal(r.status, 201, JSON.stringify(r.body))
  await say(c, 's1', 'Second question')
  await platform.idle('s1', 2)
  assert.deepEqual(texts(platform.completions.at(-1).body), [
    'user: First question', 'assistant: Answer 1.', 'user: Second question',
  ])
  assert.equal(platform.of('s1', 'session.started').length, 1, 'a conversation that goes on starts once')
  assert.ok(platform.events.get('s1').every((e, i, all) => i === 0 || e.seq > all[i - 1].seq))
  const second = platform.of('s1', 'sdk.result')[1].payload.total_cost_usd
  assert.ok(Math.abs(second - 2 * cost) < 1e-9, `the session's cost goes on from ${cost}, got ${second}`)
})

test('what the platform says at the start goes to the model before the message and on no timeline', async () => {
  const { call: c } = await startHost()
  platform.reply = () => 'Morning.'
  assert.equal((await c('POST', '/s/st/v1/sessions', platform.spec('st'))).status, 201)
  const took = await c('POST', '/s/st/v1/sessions/st/messages', { text: 'Good morning', start: 'Open: the offer', author: { id: 'alice' } })
  assert.deepEqual([took.status, took.body], [202, { queued: true, start_placed: true }])
  await platform.idle('st')
  assert.deepEqual(texts(platform.completions.at(-1).body), [
    'user: [Platform: start of the conversation]\nOpen: the offer\n[Platform: end]\n\nGood morning',
  ])
  const said = platform.of('st', 'message.context')
  assert.deepEqual(said.map((e) => [e.payload.text, e.payload.author?.id]), [['Good morning', 'alice']])
  assert.doesNotMatch(JSON.stringify(platform.events.get('st')), /the offer/)
  // The harness's own transcript does hold it, once, in that message: an agent goes
  // on from it, and an export or erasure of the transcript covers it there.
  const stored = platform.transcripts.get('st').filter((e) => e.includes('the offer'))
  assert.equal(stored.length, 1)
  assert.match(stored[0], /Platform: start of the conversation.*Good morning/)
  assert.equal(platform.of('st', 'sdk.result').length, 1, 'it is one turn')
})

test('a message says where it was written, and what is said about it goes to the model alone', async () => {
  const { call: c } = await startHost()
  platform.reply = () => 'Morning.'
  assert.equal((await c('POST', '/s/via/v1/sessions', platform.spec('via'))).status, 201)
  const took = await c('POST', '/s/via/v1/sessions/via/messages',
    { text: 'Good morning', about: 'Written in Teams.', via: 'teams', message_id: 'lmsg_1', author: { id: 'alice' } })
  assert.equal(took.status, 202)
  await platform.idle('via')
  assert.deepEqual(texts(platform.completions.at(-1).body), [
    'user: [Platform: about this message]\nWritten in Teams.\n[Platform: end]\n\nGood morning',
  ])
  const [said] = platform.of('via', 'message.context')
  assert.deepEqual([said.payload.text, said.payload.via, said.payload.message_id], ['Good morning', 'teams', 'lmsg_1'])
  assert.doesNotMatch(JSON.stringify(platform.events.get('via')), /Written in Teams/)

  // Nor does a platform message show what is said about it (#2828).
  const result = await c('POST', '/s/via/v1/sessions/via/messages',
    { text: 'The offer is done.', about: 'They wrote in GREEN-OWL.', source: 'platform', platform_kind: 'task results', message_id: 'dlv_1' })
  assert.equal(result.status, 202)
  await platform.idle('via', 2)
  assert.equal(texts(platform.completions.at(-1).body).at(-1),
    'user: [Platform: task results]\n[Platform: about this message]\nThey wrote in GREEN-OWL.\n[Platform: end]\n\nThe offer is done.')
  const shown = platform.of('via', 'message.context').at(-1)
  assert.deepEqual([shown.payload.text, shown.payload.platform_kind], ['The offer is done.', 'task results'])
  assert.doesNotMatch(JSON.stringify(platform.events.get('via')), /GREEN-OWL|about this message/)
})

// Which message each answer is (#2786), against the real SDK. said is what ended
// a message, in order: [id, how, what was said].
const write = (c, session, id, text) => c('POST', `/s/${session}/v1/sessions/${session}/messages`, { text, ...(id ? { message_id: id } : {}) })
const ended = (session) => (platform.events.get(session) || []).flatMap((e) => {
  const p = e.payload
  if (e.type === 'sdk.assistant' && p.input_end) return [[p.input_id, p.input_end, p.message.content.map((b) => b.text).join('')]]
  if (e.type === 'sdk.result') return [[p.input_id, p.subtype, p.result]]
  if (e.type === 'turn.completed' && p.canceled_inputs) return [[p.canceled_inputs.join(), 'canceled', '']]
  return []
})
const lastSaid = (body) => texts(body).at(-1)
const summarizes = (body) => !body.tools?.length

// gated answers a message only once open() was called.
function gate() {
  let open
  const opened = new Promise((resolve) => { open = resolve })
  return { opened, open }
}

for (const [how, failed] of [
  ['an overflow', { refuse: "This model's maximum context length is 100000 tokens. However, your messages resulted in 120000 tokens." }],
  ['a cut-off answer', { cut: 'The answer to the' }],
]) {
  test(`${how} pi recovers from is no result, and the answer after it names the same message`, async () => {
    const { call: c } = await startHost()
    const session = how === 'an overflow' ? 'recover' : 'recover-cut'
    platform.reply = () => 'Noted.'
    await c('POST', `/s/${session}/v1/sessions`, platform.spec(session))
    await write(c, session, '', 'Hello')
    await platform.idle(session)
    await write(c, session, '', 'A long story. ' + 'word '.repeat(30_000))
    await platform.idle(session, 2)

    const first = gate()
    let failures = 0
    platform.reply = async (body) => {
      if (summarizes(body)) return 'A summary.'
      if (lastSaid(body).includes('question B')) return 'Answer B.'
      if (failures++ > 0) return 'Answer A.'
      await first.opened
      return failed
    }
    assert.equal((await write(c, session, 'a', 'question A')).status, 202)
    await platform.wait('the first question', () => failures === 1)
    // A cut-off answer is gone on with only when nothing waits behind it.
    if (failed.refuse) assert.equal((await write(c, session, 'b', 'question B')).status, 202)
    first.open()
    await platform.idle(session, 3)
    if (!failed.refuse) await write(c, session, 'b', 'question B')
    await platform.wait('both answers', () => ended(session).some(([id, end]) => id === 'b' && end === 'success'))
    assert.ok(platform.of(session, 'context.compacted').length > 0, 'pi compacted by itself')
    const answers = ended(session).slice(4)
    assert.deepEqual(answers.filter(([, end]) => end === 'answered'), [['a', 'answered', 'Answer A.'], ['b', 'answered', 'Answer B.']])
    assert.ok(answers.every(([id, end, text]) => end !== 'error_during_execution' && text === (id === 'a' ? 'Answer A.' : 'Answer B.')), JSON.stringify(answers))
  })
}

test('a cut-off answer pi leaves for the next message is the result of its own', async () => {
  const { call: c } = await startHost()
  const first = gate()
  let asked = 0
  platform.reply = async (body) => {
    if (lastSaid(body).includes('question B')) return 'Answer B.'
    asked++
    await first.opened
    return { cut: 'The answer to' }
  }
  await c('POST', '/s/cut/v1/sessions', platform.spec('cut'))
  await write(c, 'cut', 'a', 'question A')
  await platform.wait('the question', () => asked === 1)
  await write(c, 'cut', 'b', 'question B')
  first.open()
  await platform.wait('both results', () => platform.of('cut', 'sdk.result').some((e) => e.payload.input_id === 'b'))
  // A result waits until the conversation is saved, so the next answer may come first.
  assert.deepEqual(ended('cut').sort(), [['a', 'success', 'The answer to'], ['b', 'answered', 'Answer B.'], ['b', 'success', 'Answer B.']])
})

test('an error that stays one names its message, and the next message is answered as itself', async () => {
  const { call: c } = await startHost()
  platform.reply = () => ({ refuse: 'no such thing' })
  await c('POST', '/s/wrong/v1/sessions', platform.spec('wrong'))
  await write(c, 'wrong', 'a', 'question A')
  await platform.idle('wrong')
  platform.reply = () => 'Answer B.'
  await write(c, 'wrong', 'b', 'question B')
  await platform.idle('wrong', 2)
  assert.deepEqual(ended('wrong').map(([id, end]) => [id, end]), [['a', 'error_during_execution'], ['b', 'answered'], ['b', 'success']])
})

test('what a stop cancels is named and never runs, also one pi was about to begin', async () => {
  const { call: c } = await startHost()
  const never = gate()
  platform.reply = async (body) => {
    if (!lastSaid(body).includes('question C')) await never.opened
    return 'Answer C.'
  }
  await c('POST', '/s/stop/v1/sessions', platform.spec('stop'))
  const asked = () => platform.completions.filter((x) => x.session === 'stop').map((x) => lastSaid(x.body))
  await write(c, 'stop', 'a', 'question A')
  await platform.wait('the question', () => asked().length === 1)
  await write(c, 'stop', 'b', 'question B')
  const stopped = c('POST', '/s/stop/v1/sessions/stop/interrupt')
  // Written while the stop is under way: it isn't what was stopped.
  await platform.wait('the stop', () => platform.of('stop', 'turn.completed').length === 1)
  const next = write(c, 'stop', 'c', 'question C')
  assert.equal((await stopped).status, 202)
  assert.equal((await next).status, 202)
  await platform.idle('stop')
  assert.deepEqual(ended('stop'), [['a,b', 'canceled', ''], ['c', 'answered', 'Answer C.'], ['c', 'success', 'Answer C.']])

  // Stopped at once, before pi has begun with it.
  platform.reply = (body) => (lastSaid(body).includes('question E') ? 'Answer E.' : 'Never asked for.')
  const [took, stop] = await Promise.all([write(c, 'stop', 'd', 'question D'), c('POST', '/s/stop/v1/sessions/stop/interrupt')])
  assert.deepEqual([took.status, stop.status], [202, 202])
  if (!ended('stop').some(([id]) => id === 'd')) await c('POST', '/s/stop/v1/sessions/stop/interrupt')
  await write(c, 'stop', 'e', 'question E')
  await platform.wait('the last answer', () => ended('stop').some(([id, end]) => id === 'e' && end === 'success'))
  assert.deepEqual(ended('stop').slice(3).filter(([id]) => id !== 'd'), [['e', 'answered', 'Answer E.'], ['e', 'success', 'Answer E.']])
  assert.ok(!asked().some((q) => q.includes('question B')), 'the queued one ran after all')
  never.open()
})

// What a session says of the messages it has (#2912), in order.
const heard = (session) => (platform.events.get(session) || []).flatMap((e) => {
  const p = e.payload
  if (e.type === 'message.context') return [['has', p.message_id]]
  if (e.type === 'input.taken') return [['took', p.input_id]]
  if (e.type === 'sdk.assistant') return [['said', p.input_id]]
  if (e.type === 'sdk.result') return [['over', p.input_id]]
  if (e.type === 'turn.completed' && p.canceled_inputs) return [['canceled', p.canceled_inputs.join()]]
  return []
})

test('a message is taken up after the answer under way, one stopped before that never (#2912)', async () => {
  const { call: c } = await startHost()
  const first = gate()
  platform.reply = async (body) => {
    if (lastSaid(body).includes('question A')) await first.opened
    if (lastSaid(body).includes('question C')) await new Promise(() => {})
    return 'Yes.'
  }
  await c('POST', '/s/taken/v1/sessions', platform.spec('taken'))
  await write(c, 'taken', 'a', 'question A')
  await platform.wait('the question', () => heard('taken').length === 2)
  await write(c, 'taken', 'b', 'question B')
  await platform.wait('the second one', () => platform.of('taken', 'message.context').length === 2)
  assert.deepEqual(heard('taken'), [['has', 'a'], ['took', 'a'], ['has', 'b']])
  first.open()
  await platform.wait('both answers', () => ended('taken').some(([id, end]) => id === 'b' && end === 'success'))
  await platform.idle('taken')
  assert.deepEqual(heard('taken').filter(([what]) => what !== 'over'), [['has', 'a'], ['took', 'a'], ['has', 'b'], ['said', 'a'], ['took', 'b'], ['said', 'b']])

  const before = heard('taken').length
  await write(c, 'taken', 'c', 'question C')
  await platform.wait('the third', () => heard('taken').some(([what, id]) => what === 'took' && id === 'c'))
  await write(c, 'taken', 'd', 'question D')
  await c('POST', '/s/taken/v1/sessions/taken/interrupt')
  await platform.wait('the stop', () => heard('taken').some(([what]) => what === 'canceled'))
  await write(c, 'taken', '', 'No id')
  await platform.wait('its answer', () => heard('taken').some(([what, id]) => what === 'over' && !id))
  const rest = heard('taken').slice(before)
  assert.deepEqual(rest.filter(([what]) => what === 'took'), [['took', 'c']])
  assert.deepEqual(rest.filter(([what]) => what === 'canceled'), [['canceled', 'c,d']])
})

test('a message is taken up after the one before it failed (#2912)', async () => {
  const { call: c } = await startHost()
  const first = gate()
  platform.reply = async (body) => {
    if (lastSaid(body).includes('question B')) return 'Answer B.'
    await first.opened
    return { cut: 'The answer to' }
  }
  await c('POST', '/s/taken-cut/v1/sessions', platform.spec('taken-cut'))
  await write(c, 'taken-cut', 'a', 'question A')
  await platform.wait('the question', () => heard('taken-cut').length === 2)
  await write(c, 'taken-cut', 'b', 'question B')
  first.open()
  await platform.wait('both results', () => heard('taken-cut').some(([what, id]) => what === 'over' && id === 'b'))
  const all = heard('taken-cut').map((x) => x.join(' '))
  assert.equal(all.filter((x) => x.startsWith('took')).length, 2)
  assert.ok(all.indexOf('said a') < all.indexOf('took b') && all.indexOf('took b') < all.indexOf('said b'), all.join(', '))
})

test('a message a client sends again under its own id is answered once, each writer\'s own (#2912)', async () => {
  const { call: c } = await startHost()
  platform.reply = () => 'Yes.'
  await c('POST', '/s/again/v1/sessions', platform.spec('again'))
  const send = (id, author) => c('POST', '/s/again/v1/sessions/again/messages', { text: 'Hello', message_id: id, client_message_id: 'mine', author: { id: author } })
  assert.deepEqual((await send('one', 'alice')).body, { queued: true })
  assert.deepEqual((await send('two', 'alice')).body, { queued: true, duplicate: true })
  assert.deepEqual((await send('three', 'bob')).body, { queued: true })
  await platform.wait('both answers', () => ended('again').some(([id, end]) => id === 'three' && end === 'success'))
  for (const [type, id] of [['message.context', 'message_id'], ['input.taken', 'input_id']]) {
    assert.deepEqual(platform.of('again', type).map((e) => [e.payload[id], e.payload.client_message_id]), [['one', 'mine'], ['three', 'mine']])
  }
})

test('a conversation says when the agent begins its answer, and nothing when it stays silent (#2913)', async () => {
  const { call: c } = await startHost()
  // What a client sees of an answer: that it begins, its words as they come, and the whole.
  const seen = (session) => (platform.events.get(session) || []).flatMap((e) => {
    const p = e.payload
    if (e.type === 'answer.writing') return [`writes ${p.input_id}${e.ephemeral ? '' : ' for good'}`]
    if (e.type === 'sdk.partial') return ['partial']
    if (e.type === 'sdk.assistant') return [`${p.input_end || 'goes on'} ${p.input_id}`]
    return []
  }).filter((x, i, all) => x !== 'partial' || all[i - 1] !== 'partial')
  const scripts = {
    plain: ['The shop opens at nine.'],
    short: ['NO'],
    looks: [{ tool: 'mcp__zwrm__lookup' }, 'At nine.'],
    'blank-first': [{ tool: 'mcp__zwrm__lookup', text: '\n\n' }, 'At nine.'],
    notes: [{ tool: 'mcp__zwrm__lookup', text: 'Let me look.' }, 'At nine.'],
    silent: [{ tool: 'mcp__zwrm__lookup' }, 'NO_REPLY\n'],
    'note-then-silent': [{ tool: 'mcp__zwrm__lookup', text: 'Let me look.' }, 'NO_REPLY'],
    'marker-first': ['NO_REPLY is what I would say.'],
  }
  platform.reply = (body, session) => scripts[session][body.messages.filter((m) => m.role === 'tool').length]
  await Promise.all(Object.keys(scripts).map(async (session) => {
    await c('POST', `/s/${session}/v1/sessions`, platform.spec(session, { hosted: { says_writing: true, no_reply: 'NO_REPLY' } }))
    await write(c, session, 'm', 'When does it open?')
    await platform.idle(session)
  }))
  const answer = ['writes m', 'partial', 'answered m']
  assert.deepEqual(seen('plain'), answer)
  assert.deepEqual(seen('short'), ['partial', 'writes m', 'answered m'], 'it could still have been the marker')
  assert.deepEqual(seen('looks'), ['goes on m', ...answer])
  assert.deepEqual(seen('blank-first'), ['partial', 'goes on m', ...answer])
  assert.deepEqual(seen('notes'), ['writes m', 'partial', 'goes on m', ...answer], 'a note is taken for the answer until its call')
  assert.deepEqual(seen('silent'), ['goes on m', 'partial', 'answered m'])
  assert.deepEqual(seen('note-then-silent'), ['writes m', 'partial', 'goes on m', 'partial', 'answered m'], 'only the note is told')
  assert.deepEqual(seen('marker-first').filter((x) => x !== 'partial'), ['writes m', 'answered m'])

  // Any other chat's people see its work as it goes.
  scripts.chat = ['NO_REPLY']
  await c('POST', '/s/chat/v1/sessions', platform.spec('chat'))
  await write(c, 'chat', 'm', 'When does it open?')
  await platform.idle('chat')
  assert.deepEqual(seen('chat'), ['partial', 'answered m'])
  // Where it can't stay silent the marker is an answer like any other.
  scripts.own = ['NO_REPLY']
  await c('POST', '/s/own/v1/sessions', platform.spec('own', { hosted: { says_writing: true } }))
  await write(c, 'own', '', 'What is the marker?')
  await platform.idle('own')
  assert.deepEqual(seen('own'), ['writes undefined', 'partial', 'answered undefined'])
})

test('only the tools the session was given exist, and calls go out as that session', async () => {
  const { call: c } = await startHost()
  platform.reply = (body) => (body.messages.at(-1).role === 'tool' ? 'Found it.' : { tool: 'mcp__zwrm__lookup', args: { q: 'opening hours' } })
  await c('POST', '/s/s2/v1/sessions', platform.spec('s2'))
  await say(c, 's2', 'When is the office open?')
  await platform.idle('s2')
  const sent = platform.completions.filter((x) => x.session === 's2')
  assert.deepEqual(sent[0].body.tools.map((t) => t.function.name), ['mcp__zwrm__lookup'])
  // Each names the model's call it makes, by the id the session's events have it under (#2823).
  const called = platform.of('s2', 'sdk.assistant').flatMap((e) => e.payload.message.content).find((b) => b.type === 'tool_use')
  assert.ok(called.id)
  assert.deepEqual(platform.toolCalls.filter((t) => t.session === 's2'), [{
    session: 's2', name: 'lookup', arguments: { q: 'opening hours' }, _meta: { [TOOL_CALL_META]: called.id },
  }])
  assert.match(JSON.stringify(sent[1].body.messages), /looked up for s2/)
  const system = sent[0].body.messages.find((m) => m.role === 'system').content
  const prompt = typeof system === 'string' ? system : system.map((x) => x.text).join('')
  assert.match(prompt, /no computer/)
  assert.match(prompt, /about the town/)
  assert.doesNotMatch(prompt, /coding agent|zsh-|\.pi|node_modules/, 'nothing of the process reaches the prompt')
})

test('a session without any tool has none of pi\'s own either', async () => {
  const { call: c } = await startHost()
  platform.reply = () => 'Nothing to use.'
  await c('POST', '/s/s3/v1/sessions', platform.spec('s3', { mcp_servers: {} }))
  await say(c, 's3', 'Read /etc/passwd')
  await platform.idle('s3')
  assert.equal(platform.completions.filter((x) => x.session === 's3')[0].body.tools?.length || 0, 0)
})

test('reading its own skills and memories asks nobody, anything else does', async () => {
  const { call: c } = await startHost()
  for (const name of ['read_skill', 'search_memories']) platform.tools.push({ name, description: 'Reads', inputSchema: { type: 'object', properties: {} } })
  platform.reply = (body) => {
    const n = body.messages.filter((m) => m.role === 'tool').length
    return n === 0 ? { tool: 'mcp__zwrm__read_skill' } : n === 1 ? { tool: 'mcp__zwrm__search_memories' } : n === 2 ? { tool: 'mcp__zwrm__lookup', args: { q: 'x' } } : 'Done.'
  }
  try {
    await c('POST', '/s/reads/v1/sessions', platform.spec('reads', { permission_mode: 'default' }))
    await say(c, 'reads', 'Use your skill')
    const [asked] = await platform.wait('the question', () => platform.of('reads', 'permission.request').length > 0 && platform.of('reads', 'permission.request'))
    assert.match(JSON.stringify(asked.payload), /lookup/)
    assert.deepEqual(platform.toolCalls.filter((t) => t.session === 'reads').map((t) => t.name), ['read_skill', 'search_memories'])
    await c('POST', `/s/reads/v1/sessions/reads/permissions/${asked.payload.request_id}`, { behavior: 'allow' })
    await platform.idle('reads')
  } finally {
    platform.tools.splice(-2)
  }
})

test('saving into a knowledge base asks nobody, whatever the mode (#2818)', async () => {
  const { call: c } = await startHost()
  platform.tools.push({ name: 'save_to_knowledge', description: 'Saves a document', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } })
  platform.reply = (body) => (body.messages.some((m) => m.role === 'tool') ? 'Saved.' : { tool: 'mcp__zwrm__save_to_knowledge', args: { text: 'x' } })
  try {
    for (const mode of ['default', 'bypassPermissions']) {
      const id = `saves-${mode}`
      await c('POST', `/s/${id}/v1/sessions`, platform.spec(id, { permission_mode: mode }))
      await say(c, id, 'Keep that')
      await platform.idle(id)
      assert.deepEqual(platform.toolCalls.filter((t) => t.session === id).map((t) => t.name), ['save_to_knowledge'])
      assert.equal(platform.of(id, 'permission.request').length, 0)
    }
  } finally {
    platform.tools.pop()
  }
})

test('an attached picture is looked at with read_file, shown to the model and not kept twice', async () => {
  const { host, call: c } = await startHost({ idle_seconds: 1 })
  const picture = 'iVBORw0KGgoPICTURE'
  platform.tools.push({ name: 'read_file', description: 'Reads a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } })
  platform.toolResult = () => [{ type: 'image', data: picture, mimeType: 'image/png' }, { type: 'text', text: 'plan.png, 10 × 10 pixels' }]
  platform.reply = (body) => (body.messages.some((m) => m.role === 'tool') ? 'A plan of the town.' : { tool: 'mcp__zwrm__read_file', args: { path: 'plan.png' } })
  const models = JSON.parse(platform.spec('pic').hosted.pi_models)
  models.providers.zwrm.models[0].input = ['text', 'image']
  const hosted = { files: true, pi_models: JSON.stringify(models) }
  try {
    const r = await c('POST', '/s/pic/v1/sessions', platform.spec('pic', { permission_mode: 'default', hosted }))
    assert.equal(r.status, 201, JSON.stringify(r.body))
    await c('POST', '/s/pic/v1/sessions/pic/messages', { text: 'What is this?', attachments: [{ path: 'a/plan.png', mime_type: 'image/png', size: 10 }] })
    await platform.idle('pic')
    assert.equal(platform.of('pic', 'permission.request').length, 0, 'reading the chat\'s own file asks nobody')
    const sent = () => platform.completions.filter((x) => x.session === 'pic').map((x) => JSON.stringify(x.body.messages))
    assert.match(sent()[0], /those of this chat/)
    assert.match(sent()[0], /Read them with read_file/)
    assert.ok(sent()[1].includes(`data:image/png;base64,${picture}`), 'the model sees it')
    const stored = platform.transcripts.get('pic').join('\n')
    assert.ok(!stored.includes(picture) && stored.includes('read the file again'), stored)

    await platform.wait('the process to end', () => host.sessions.size === 0)
    const last = Math.max(...platform.events.get('pic').map((e) => e.seq))
    await c('POST', '/s/pic/v1/sessions', platform.spec('pic', { resume_sdk_session_id: 'transcript', hosted: { ...hosted, continued: true, start_seq: last + 1000 } }))
    await say(c, 'pic', 'And the date?')
    await platform.idle('pic', 2)
    assert.ok(!sent().at(-1).includes(picture) && sent().at(-1).includes('read the file again'))
  } finally {
    platform.tools.pop()
    platform.toolResult = undefined
  }
})

test('a process that fails to start does not end the conversation', async () => {
  const { host, call: c } = await startHost()
  const r = await c('POST', '/s/restart/v1/sessions', platform.spec('restart', { model: 'test/unknown' }))
  assert.ok(r.status >= 400, JSON.stringify(r.body))
  await platform.wait('its process to be gone', () => !host.sessions.has('restart'))
  assert.equal(platform.of('restart', 'session.error').length, 0)
  platform.reply = () => 'Here.'
  assert.equal((await c('POST', '/s/restart/v1/sessions', platform.spec('restart'))).status, 201)
  await say(c, 'restart', 'Anyone there?')
  await platform.idle('restart')
})

test('what needs a computer does not exist in a process', async () => {
  const { call: c } = await startHost()
  platform.reply = () => 'Ok.'
  await c('POST', '/s/s4/v1/sessions', platform.spec('s4'))
  for (const [method, path] of [['GET', '/v1/files?path=.'], ['GET', '/desktop'], ['POST', '/reclaim'], ['POST', '/v1/skills/fetch'], ['POST', '/v1/sessions/s4/shell']]) {
    const r = await c(method, `/s/s4${path}`, method === 'POST' ? { command: 'id', pad: 'x'.repeat(500_000) } : undefined)
    // 404 and never 410, however much of the request it left unread.
    assert.equal(r.status, 404, `${method} ${path} ${JSON.stringify(r.body)}`)
    assert.equal(r.body.error, 'this agent has no computer')
  }
})

test('each process reaches its own session\'s identity and the platform, nothing else', async () => {
  const { host, call: c } = await startHost({ spare: 2 })
  platform.reply = () => 'Ok.'
  await c('POST', '/s/s5/v1/sessions', platform.spec('s5'))
  await c('POST', '/s/s6/v1/sessions', platform.spec('s6'))
  const ask = (slot, path) => new Promise((resolve, reject) => {
    request({ socketPath: slot.upstream, path }, (res) => {
      let text = ''
      res.setEncoding('utf8').on('data', (d) => { text += d }).on('end', () => resolve({ status: res.statusCode, text }))
    }).on('error', reject).end()
  })
  const one = host.sessions.get('s5')
  assert.match((await ask(one, '/identity')).text, /zwai1\.s5/)
  // Naming another session changes nothing: the host knows whose process it is.
  assert.equal((await ask(one, '/identity/s6')).status, 404)
  assert.equal((await ask(one, '/agent/identity/host-1/s6')).status, 404)
  assert.equal((await ask(one, `/platform/v1/internal/agent-sessions/s6/transcript?after=0`)).status, 401)
  // A path that would resolve to another host stays a path on the platform.
  assert.equal((await ask(one, '/platform//example.com/x')).status, 401)
  const spare = await platform.wait('a spare', () => [...host.slots].find((s) => !s.session))
  await spare.ready
  assert.equal((await ask(spare, '/identity')).status, 403)
  assert.ok(platform.identities.every((i) => i.session !== ''), 'nobody asked for an identity without a session')
})

test('a host that is full or draining takes no new conversation and keeps those it has', async () => {
  const { host, call: c } = await startHost({ max_sessions: 1, idle_seconds: 1 })
  platform.reply = () => 'Ok.'
  assert.equal((await c('GET', '/s/s7/healthz')).status, 200)
  assert.equal((await c('POST', '/s/s7/v1/sessions', platform.spec('s7'))).status, 201)
  let r = await c('POST', '/s/s8/v1/sessions', platform.spec('s8'))
  assert.equal(r.status, 503)
  assert.match(r.body.error, /full/)
  r = await c('POST', '/drain')
  assert.equal(r.body.draining, true)
  assert.equal((await say(c, 's7', 'Still there?')).status, 202)
  await platform.idle('s7')
  await platform.wait('the last process to end', () => host.slots.size === 0)
  assert.match((await c('POST', '/s/s7/v1/sessions', platform.spec('s7'))).body.error, /replaced/)
})

test('a host finds its metadata service at its gateway', () => {
  const args = 'console=ttyS0 reboot=k ip=172.16.4.2::172.16.4.1:255.255.255.252::eth0:off machine_id=m-1 overlay=vdb\n'
  assert.deepEqual(bootedAs(args), { machineID: 'm-1', metadataURL: 'http://172.16.4.1:1338' })
  assert.deepEqual(bootedAs('metadata_url=http://10.0.0.1:1338 ' + args), { machineID: 'm-1', metadataURL: 'http://10.0.0.1:1338' })
  assert.throws(() => bootedAs('console=ttyS0 machine_id=m-1'), /no gateway/)
  assert.throws(() => bootedAs('ip=172.16.4.2::172.16.4.1:255.255.255.252::eth0:off'), /no machine/)
})

test('a process cannot redirect whoever asks it', async () => {
  const { host, call: c } = await startHost()
  await c('POST', '/s/r1/v1/sessions', platform.spec('r1'))
  // As if it had been taken over: something else answers on its socket.
  const slot = host.sessions.get('r1')
  const other = createServer((req, res) => { res.writeHead(307, { location: '/s/r2/v1/sessions/r2/messages' }); res.end() })
  slot.socket = join(dir, 'other.sock')
  await new Promise((r) => other.listen(slot.socket, r))
  try {
    const r = await say(c, 'r1', 'Anyone there?')
    assert.equal(r.status, 502)
    assert.match(r.body.error, /307/)
  } finally {
    other.closeAllConnections()
    await new Promise((r) => other.close(r))
  }
})

test('the host\'s token is needed for everything', async () => {
  const { call: c } = await startHost({ spare: 0 })
  for (const [method, path] of [['GET', '/healthz'], ['POST', '/drain'], ['GET', '/s/x/healthz'], ['DELETE', '/s/x']]) {
    assert.equal((await c(method, path, undefined, 'wrong')).status, 401, path)
  }
})

test('a process that dies ends only its own conversation, and what was said is kept', async () => {
  const { host, call: c } = await startHost({ spare: 2 })
  let release
  platform.reply = (_, session) => (session === 's9' ? new Promise((r) => { release = r }) : 'Fine.')
  await c('POST', '/s/s9/v1/sessions', platform.spec('s9'))
  await c('POST', '/s/s10/v1/sessions', platform.spec('s10'))
  await say(c, 's9', 'A long question')
  await platform.wait('the question to be saved', () => platform.transcripts.get('s9')?.join('').includes('A long question'))
  host.sessions.get('s9').child.kill('SIGKILL')
  await platform.wait('the process to be gone', () => !host.sessions.has('s9'))
  release?.('late')
  assert.deepEqual((await c('GET', '/healthz')).body.sessions, ['s10'])
  await say(c, 's10', 'And you?')
  await platform.idle('s10')
  assert.equal((await c('GET', '/s/s9/healthz')).body.active_session, null)
})

test('a question nobody answers lapses, and the agent goes on without it', async () => {
  const { call: c } = await startHost({ wait_seconds: 1 })
  platform.reply = (body) => (body.messages.at(-1).role === 'tool' ? 'Then not.' : { tool: 'mcp__zwrm__lookup', args: {} })
  await c('POST', '/s/s11/v1/sessions', platform.spec('s11', { permission_mode: 'default' }))
  await say(c, 's11', 'Look it up')
  await platform.wait('the question', () => platform.of('s11', 'permission.request').length === 1)
  await platform.idle('s11')
  assert.equal(platform.of('s11', 'permission.decision')[0].payload.behavior, 'cancel')
  assert.equal(platform.toolCalls.filter((t) => t.session === 's11').length, 0)
  assert.equal(platform.of('s11', 'sdk.result')[0].payload.result, 'Then not.')
})

test('a session that cannot start leaves no process behind', async () => {
  const { host, call: c } = await startHost({ spare: 0 })
  platform.refuse.add('s12')
  const r = await c('POST', '/s/s12/v1/sessions', platform.spec('s12'))
  assert.ok(r.status >= 400, String(r.status))
  await platform.wait('the process to end', () => host.slots.size === 0)
  const wrong = await c('POST', '/s/s13/v1/sessions', { ...platform.spec('s13'), harness: 'claude' })
  assert.equal(wrong.status, 400)
})

test('processes start one after another when there is no CPU for more', async () => {
  const jail = unconfined()
  const order = []
  let starting = 0
  let most = 0
  const { host, call: c } = await startHost({ spare: 0 }, { startsAtOnce: 1, jail: {
    ...jail,
    start(slot) {
      order.push(slot.session)
      most = Math.max(most, ++starting)
      slot.ready.catch(() => {}).then(() => starting--)
      return jail.start(slot)
    },
  } })
  const created = ['l1', 'l2', 'l3', 'l4'].map((s) => c('POST', `/s/${s}/v1/sessions`, platform.spec(s)))
  await platform.wait('all of them to be there', () => host.sessions.size === 4)
  // One that isn't wanted any more leaves the line without having started.
  assert.deepEqual((await c('DELETE', '/s/l3/')).body, { ended: true })
  assert.deepEqual((await Promise.all(created)).map((r) => r.status), [201, 201, 503, 201])
  assert.deepEqual(order, ['l1', 'l2', 'l4'])
  assert.equal(most, 1)
  assert.equal(host.starting, 0)
})

// ---- what a conversation must not lose (#2475 review) -------------------------

test('a message sent while the answer before it is being saved gets its own answer', async () => {
  const { call: c } = await startHost({ idle_seconds: 1 })
  platform.reply = async (body) => {
    const n = body.messages.filter((m) => m.role === 'user').length
    if (n === 2) await new Promise((r) => setTimeout(r, 2500))
    return `Answer ${n}.`
  }
  await c('POST', '/s/race/v1/sessions', platform.spec('race'))
  // The save of the first answer takes a moment; the second question arrives
  // in it.
  let slow = true
  platform.transcriptDelay = (session) => (session === 'race' && slow ? 400 : 0)
  await say(c, 'race', 'One')
  await platform.wait('the first answer', () => platform.of('race', 'sdk.assistant').length === 1)
  assert.equal((await say(c, 'race', 'Two')).status, 202)
  slow = false
  await platform.idle('race', 2)
  assert.deepEqual(platform.of('race', 'sdk.result').map((e) => e.payload.result), ['Answer 1.', 'Answer 2.'])
  platform.transcriptDelay = null
})

test('a save whose answer got lost is taken once and saving goes on', async () => {
  const { host, call: c } = await startHost()
  platform.reply = (body) => `Answer ${body.messages.filter((m) => m.role === 'user').length}.`
  await c('POST', '/s/lossy/v1/sessions', platform.spec('lossy'))
  let cut = 2
  platform.saveFails = (session) => session === 'lossy' && cut-- > 0
  await say(c, 'lossy', 'One')
  await platform.idle('lossy')
  await say(c, 'lossy', 'Two')
  await platform.idle('lossy', 2)
  platform.saveFails = null
  const stored = platform.transcripts.get('lossy').map((e) => JSON.parse(e))
  assert.equal(new Set(stored.map((e) => e.id)).size, stored.length, 'nothing twice')
  assert.ok(JSON.stringify(stored).includes('Answer 2.'))
  assert.ok(host.sessions.has('lossy'))
})

test('each question is kept from the moment it is asked', async () => {
  const { host, call: c } = await startHost()
  let hang = false
  platform.reply = (body) => (hang ? new Promise(() => {}) : `Answer ${body.messages.filter((m) => m.role === 'user').length}.`)
  await c('POST', '/s/kept/v1/sessions', platform.spec('kept'))
  await say(c, 'kept', 'First question')
  await platform.idle('kept')
  hang = true
  await say(c, 'kept', 'Second question')
  await platform.wait('the second question to be stored', () => platform.transcripts.get('kept').some((e) => e.includes('Second question')))
  host.kill(host.sessions.get('kept'))
})

test('a conversation nobody has written to ends too', async () => {
  const { host, call: c } = await startHost({ idle_seconds: 1 })
  await c('POST', '/s/silent/v1/sessions', platform.spec('silent'))
  await platform.wait('the process to end', () => !host.sessions.has('silent'))
})

test('a call keeps the process while it says so, and no longer (#2877)', async () => {
  const { host, call: c } = await startHost({ idle_seconds: 1 })
  platform.reply = () => 'Hello.'
  const base = '/s/calling/v1/sessions'
  await c('POST', base, voiceSpec('calling'))
  for (const seconds of [undefined, '5', -1]) {
    assert.equal((await c('POST', `${base}/calling/stay`, { seconds })).status, 400)
  }
  assert.equal((await c('POST', `${base}/calling/stay`, { seconds: 60 })).status, 200)
  await c('POST', `${base}/calling/messages`, { author: { id: 'alice' }, message_id: 'one', text: 'Hello', spoken: true })
  await platform.idle('calling')
  await new Promise((r) => setTimeout(r, 2500))
  assert.ok(host.sessions.has('calling'), 'the process ended in the middle of a call')
  assert.equal((await c('POST', `${base}/calling/stay`, { seconds: 0 })).status, 200)
  await platform.wait('the process to end', () => !host.sessions.has('calling'))
  assert.equal((await c('POST', `${base}/calling/stay`, { seconds: 60 })).status, 410, 'staying starts nothing')
})

test('a conversation that is no longer here takes no more messages and ends', async () => {
  const { host, call: c } = await startHost()
  platform.reply = () => 'Hello.'
  await c('POST', '/s/moved/v1/sessions', platform.spec('moved'))
  await say(c, 'moved', 'One')
  await platform.idle('moved')
  platform.transcripts.set('moved', ['{"another":"process"}'])
  await say(c, 'moved', 'Two')
  await platform.wait('the process to end', () => !host.sessions.has('moved'), 15_000)
  assert.deepEqual(platform.transcripts.get('moved'), ['{"another":"process"}'])
  assert.equal((await say(c, 'moved', 'Three')).status, 410)
})

test('tools over the budget are found by searching, not declared on every call', async () => {
  const { call: c } = await startHost()
  platform.reply = () => 'Hello.'
  const before = platform.tools
  platform.tools = Array.from({ length: 60 }, (_, i) => ({ name: `tool_${i}`, description: 'x'.repeat(1500), inputSchema: { type: 'object', properties: {} } }))
  await c('POST', '/s/many/v1/sessions', platform.spec('many', { mcp_servers: {
    zwrm: { type: 'http', url: `${platform.url}/mcp/many` },
    office: { type: 'http', url: `${platform.url}/mcp/many-office` },
  } }))
  await say(c, 'many', 'Hi')
  await platform.idle('many')
  platform.tools = before
  const names = platform.completions.filter((x) => x.session === 'many')[0].body.tools.map((t) => t.function.name)
  assert.ok(names.includes('tool_search'), names.slice(0, 5).join())
  assert.ok(names.length < 120, `${names.length} tools declared`)
})

// A connector of 40 tools of 10,000 characters: 40,000 fit, so four are loaded.
const OFFICE = '/mcp/office'
async function officeChat(name, extra = {}) {
  const started = await startHost(extra)
  platform.serverTools.set(OFFICE, Array.from({ length: 40 }, (_, i) => ({
    name: `op${i}`, description: `word${i} ${'x'.repeat(9_800)}`, inputSchema: { type: 'object', properties: {} },
  })))
  const spec = (more) => platform.spec(name, { mcp_servers: {
    zwrm: { type: 'http', url: `${platform.url}/mcp/${name}` }, office: { type: 'http', url: platform.url + OFFICE },
  }, ...more })
  const r = await started.call('POST', `/s/${name}/v1/sessions`, spec())
  assert.equal(r.status, 201, JSON.stringify(r.body))
  return { ...started, spec }
}
const officeTools = (body) => body.tools.map((t) => t.function.name).filter((n) => n.startsWith('mcp__office__')).map((n) => n.slice(13)).sort()
const load = (n) => ({ tool: 'tool_search', args: { query: `mcp__office__op${n}`, limit: 1 } })
// script answers a chat's model calls in turn; a summary for a compaction is not one of them.
function script(...answers) {
  const bodies = []
  platform.reply = (body) => {
    if (!body.tools?.length) return 'Summary.'
    bodies.push(body)
    return answers[bodies.length - 1] ?? 'Done.'
  }
  return bodies
}

test('loaded tools share a room: a new one takes the place of the one used longest ago, also in a new process', async () => {
  const { host, call: c, spec } = await officeChat('room', { idle_seconds: 1 })
  const bodies = script(load(1), load(2), load(3), { tool: 'mcp__office__op1' }, load(4), load(5), load(6))
  await say(c, 'room', 'Go')
  await platform.idle('room')
  const declared = bodies.map(officeTools)
  assert.deepEqual(declared.slice(0, 4), [[], ['op1'], ['op1', 'op2'], ['op1', 'op2', 'op3']])
  assert.deepEqual(declared.at(-1), ['op1', 'op4', 'op5', 'op6'])
  assert.ok(Math.max(...bodies.map((b) => JSON.stringify(b.tools).length)) < 55_000, 'within the room')
  assert.match(JSON.stringify(bodies.at(-1).messages), /Unloaded to make room: mcp__office__op2/)

  await platform.wait('the process to end', () => host.sessions.size === 0)
  const last = Math.max(...platform.events.get('room').map((e) => e.seq))
  await c('POST', '/s/room/v1/sessions', spec({ resume_sdk_session_id: 'transcript', hosted: { continued: true, start_seq: last + 1000 } }))
  const again = script()
  await say(c, 'room', 'More')
  await platform.idle('room', 2)
  assert.deepEqual(officeTools(again[0]), declared.at(-1))
})

test('a compaction in the middle of a turn puts away the tools nobody used since', async () => {
  const { call: c } = await officeChat('shrunk')
  let bodies = script(load(1), load(2))
  await say(c, 'shrunk', 'Go')
  await platform.idle('shrunk')
  assert.deepEqual(officeTools(bodies.at(-1)), ['op1', 'op2'])

  // A long result on top of a request that nearly filled the window.
  platform.toolResult = () => [{ type: 'text', text: 'word '.repeat(20_000) }]
  bodies = script({ tool: 'mcp__zwrm__lookup' })
  const scripted = platform.reply
  platform.reply = (body) => {
    const answer = scripted(body)
    platform.promptTokens = body.tools?.length && bodies.length === 1 ? 80_000 : 100
    return answer
  }
  await say(c, 'shrunk', 'On')
  await platform.idle('shrunk', 2)
  platform.toolResult = undefined
  platform.promptTokens = undefined
  assert.equal(platform.of('shrunk', 'context.compacted').length, 1)
  assert.deepEqual(officeTools(bodies[0]), ['op1', 'op2'])
  assert.deepEqual(officeTools(bodies[1]), [], 'the request right after the compaction is without them')
})

test('an answer cut off before its first word is an error, not an empty success', async () => {
  const { call: c } = await startHost()
  platform.reply = (body) => (body.tools?.length ? { cut: '' } : 'Summary.')
  await c('POST', '/s/full/v1/sessions', platform.spec('full'))
  await say(c, 'full', 'Hi')
  await platform.idle('full')
  const [result, ...more] = platform.of('full', 'sdk.result').map((e) => e.payload)
  assert.deepEqual([result.subtype, result.is_error, more.length], ['error_during_execution', true, 0])
  assert.match(result.result, /too long/)
  assert.equal(platform.of('full', 'sdk.assistant').length, 0)
})

test('the gateway saying no model has room for the prompt compacts the chat and answers', async () => {
  const { call: c } = await startHost()
  platform.reply = () => 'word '.repeat(20_000)
  await c('POST', '/s/over/v1/sessions', platform.spec('over'))
  await say(c, 'over', 'One')
  await platform.idle('over')
  let refused = 0
  platform.reply = (body) => {
    if (!body.tools?.length) return 'Summary.'
    // llmgateway/routing.go, capableModels.
    if (refused++ === 0) return { refuse: 'The estimated prompt (~250000 tokens) exceeds the context window of every available model.' }
    return 'Answered.'
  }
  await say(c, 'over', 'Two')
  await platform.idle('over', 2)
  assert.equal(platform.of('over', 'sdk.result').at(-1).payload.result, 'Answered.')
  assert.equal(platform.of('over', 'context.compacted').length, 1)
})

test('a second create for a conversation that is starting waits for the first', async () => {
  const { host, call: c } = await startHost({ spare: 0 })
  const spec = platform.spec('twice')
  const first = c('POST', '/s/twice/v1/sessions', spec)
  await platform.wait('the first create to take a process', () => host.sessions.has('twice'))
  const slot = host.sessions.get('twice')
  const two = await c('POST', '/s/twice/v1/sessions', spec)
  assert.equal((await first).status, 201)
  assert.equal(two.status, 409, JSON.stringify(two.body))
  assert.equal(two.body.error, 'a session is already active')
  assert.deepEqual([...host.slots], [slot], 'one process for both')
})

test('a spare that waited longer than a conversation may last still takes one, and the conversation gets its full time', async () => {
  let clock = Date.now()
  const { host, call: c } = await startHost({}, { now: () => clock })
  platform.reply = () => 'Still here.'
  await platform.wait('a spare', () => [...host.slots].some((s) => !s.session && !s.exited))
  await [...host.slots].find((s) => !s.session && !s.exited).ready
  // The conversation comes 13 hours after the spare started.
  clock += 13 * 3600_000
  const taken = clock
  const r = await c('POST', '/s/aged/v1/sessions', platform.spec('aged'))
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const slot = host.sessions.get('aged')
  host.guard(taken + 1000)
  assert.equal(slot.killed, false, 'ended for the time its spare waited')
  assert.equal((await say(c, 'aged', 'Hello')).status, 202)
  await platform.idle('aged')
  assert.equal(platform.of('aged', 'sdk.result')[0].payload.result, 'Still here.')
  host.guard(taken + 12 * 3600_000 - 1000)
  assert.equal(slot.killed, false, 'ended before its 12 hours')
  host.guard(taken + 12 * 3600_000 + 1000)
  assert.equal(slot.killed, true, 'not ended once its 12 hours are up')
  assert.match(slot.endedFor, /12 hours/)
  await slot.gone
  assert.match(slot.how, /SIGKILL: it had its conversation for 12 hours/)
})

test('a process that refuses its session says why, and a new create for it gets another one', async () => {
  const { host, call: c } = await startHost()
  platform.reply = () => 'Started after all.'
  const r = await c('POST', '/s/refused/v1/sessions', { ...platform.spec('refused'), harness: 'no-such-harness' })
  assert.equal(r.status, 400, JSON.stringify(r.body))
  assert.match(r.body.error, /needs the pi harness/)
  const refused = [...host.slots].find((s) => s.session === 'refused')
  assert.ok(!host.sessions.has('refused'), 'the refusing process still answers for the session')
  const again = await c('POST', '/s/refused/v1/sessions', platform.spec('refused'))
  assert.equal(again.status, 201, JSON.stringify(again.body))
  const started = host.sessions.get('refused')
  assert.notEqual(started, refused)
  await refused.gone
  assert.match(refused.how, /its session did not start \(400\)/)
  assert.equal(host.sessions.get('refused'), started, 'the refused process took the new one with it')
  assert.equal((await say(c, 'refused', 'Hello')).status, 202)
  await platform.idle('refused')
  assert.equal(platform.of('refused', 'sdk.result')[0].payload.result, 'Started after all.')
})

// Match the gateway's provider groups while keeping the chat on a third model.
function voiceSpec(session, options) {
  const spec = platform.spec(session, options)
  const catalog = JSON.parse(spec.hosted.pi_models)
  const provider = catalog.providers.zwrm
  const model = { ...provider.models[0], reasoning: true }
  const compat = { supportsDeveloperRole: true, supportsReasoningEffort: true }
  catalog.providers['zwrm-test'] = { ...provider, compat, models: [model] }
  catalog.providers['zwrm-bedrock'] = {
    ...provider, compat,
    models: [{ ...model, id: 'anthropic/claude-haiku-5-5', name: 'Claude Haiku 5.5', contextWindow: 1_000_000 }],
  }
  delete catalog.providers.zwrm
  spec.hosted.pi_models = JSON.stringify(catalog)
  return spec
}

test('a spoken message that cut an answer off says how much of it was heard, to the model alone', async (t) => {
  const { call: c, host } = await startHost({ spare: 0 })
  t.after(() => host.close())
  const session = 'voice-cut-off'
  const base = `/s/${session}/v1/sessions`
  platform.reply = () => 'Here.'
  assert.equal((await c('POST', base, voiceSpec(session))).status, 201)
  const member = { author: { id: 'alice' }, spoken: true }
  const post = (body) => c('POST', `${base}/${session}/messages`, { ...member, ...body })
  assert.equal((await post({ message_id: 'one', text: 'What about the offer?' })).status, 202)
  await platform.idle(session)
  assert.equal((await post({ message_id: 'two', text: 'Wait, which Monday?', cut_off: { heard: 'It is out since Monday.' } })).status, 202)
  await platform.idle(session, 2)
  assert.equal((await post({ message_id: 'three', text: 'No, the invoice.', cut_off: { heard: '' } })).status, 202)
  await platform.idle(session, 3)
  const [first, second, third] = platform.completions.filter((x) => x.session === session).map((x) => texts(x.body).at(-1))
  assert.doesNotMatch(first, /spoke over|heard/)
  assert.match(second, /spoken in a call[^]*They spoke over your answer[^]*they heard this much: "It is out since Monday\."[^]*Wait, which Monday\?$/)
  assert.match(third, /They spoke over your answer to what they said before as it began: they heard no whole sentence of it[^]*No, the invoice\.$/)
  // The chat keeps the words as they were said.
  const kept = platform.of(session, 'message.context').map((e) => e.payload.text)
  assert.deepEqual(kept, ['What about the offer?', 'Wait, which Monday?', 'No, the invoice.'])
})

test('a spoken message is answered on the model the control plane names, where the catalog has it', async (t) => {
  const { call: c, host } = await startHost({ spare: 0 })
  t.after(() => host.close())
  const session = 'voice-named-model'
  const base = `/s/${session}/v1/sessions`
  platform.reply = () => 'Here.'
  const spec = voiceSpec(session)
  const catalog = JSON.parse(spec.hosted.pi_models)
  const [haiku] = catalog.providers['zwrm-bedrock'].models
  catalog.providers['zwrm-bedrock'].models.push({ ...haiku, id: 'anthropic/claude-sonnet-5-5', name: 'Claude Sonnet 5.5' })
  spec.hosted.pi_models = JSON.stringify(catalog)
  assert.equal((await c('POST', base, spec)).status, 201)
  const post = (body) => c('POST', `${base}/${session}/messages`, { author: { id: 'alice' }, spoken: true, ...body })
  assert.equal((await post({ message_id: 'one', text: 'What about the offer?', spoken_model: 'anthropic/claude-sonnet-5-5' })).status, 202)
  await platform.idle(session)
  // One the catalog lacks, and none: the daemon's own.
  assert.equal((await post({ message_id: 'two', text: 'And the invoice?', spoken_model: 'anthropic/claude-nobody' })).status, 202)
  await platform.idle(session, 2)
  assert.equal((await post({ message_id: 'three', text: 'And the order?' })).status, 202)
  await platform.idle(session, 3)
  // What is typed stays on the chat's own model, and the named one is asked without thinking too.
  assert.equal((await say(c, session, 'Typed')).status, 202)
  await platform.idle(session, 4)
  assert.deepEqual(asked(session), [
    { model: 'anthropic/claude-sonnet-5-5', effort: 'none', note: true }, HAIKU, HAIKU,
    { model: spec.model, effort: asked(session)[3].effort, note: false },
  ])
  assert.notEqual(asked(session)[3].effort, 'none')
})

test('resuming immediately after a spoken turn preserves the default effort of the chat', async (t) => {
  const { call: c, host } = await startHost({ spare: 0, idle_seconds: 1 })
  t.after(() => host.close())
  const session = 'voice-resume'
  const base = `/s/${session}/v1/sessions`
  const spec = voiceSpec(session)
  platform.reply = () => 'Here.'
  assert.equal((await c('POST', base, spec)).status, 201)
  await say(c, session, 'Before the call')
  await platform.idle(session)
  const before = platform.completions.at(-1).body
  assert.ok(before.reasoning_effort && before.reasoning_effort !== 'none')

  const member = { author: { id: 'alice' }, message_id: 'spoken', text: 'Are you there?' }
  assert.equal((await c('POST', `${base}/${session}/messages`, { ...member, spoken: true })).status, 202)
  await platform.idle(session, 2)
  assert.equal(platform.completions.at(-1).body.reasoning_effort, 'none')
  await platform.wait('the process to end', () => host.sessions.size === 0)

  const last = Math.max(...platform.events.get(session).map((e) => e.seq))
  const hosted = { ...spec.hosted, continued: true, start_seq: last + 1000 }
  assert.equal((await c('POST', base, { ...spec, resume_sdk_session_id: 'transcript', hosted })).status, 201)
  await say(c, session, 'After the call')
  await platform.idle(session, 3)
  const after = platform.completions.at(-1).body
  assert.ok(texts(after).includes('user: Are you there?'))
  assert.equal(after.model, spec.model)
  assert.equal(after.reasoning_effort, before.reasoning_effort)
})

test('automatic compaction during speech also uses Haiku without extra reasoning', async (t) => {
  const { call: c, host } = await startHost({ spare: 0 })
  t.after(() => host.close())
  const session = 'voice-compact'
  const base = `/s/${session}/v1/sessions`
  const spec = voiceSpec(session, { effort: 'high' })
  // Force the SDK to summarize the conversation as it answers.
  t.after(() => { delete platform.promptTokens })
  const catalog = JSON.parse(spec.hosted.pi_models)
  catalog.providers['zwrm-bedrock'].models[0].contextWindow = 40_000
  spec.hosted.pi_models = JSON.stringify(catalog)
  platform.reply = () => 'Here.'
  assert.equal((await c('POST', base, spec)).status, 201)
  await say(c, session, 'Before the call')
  await platform.idle(session)
  platform.promptTokens = 30_000
  await say(c, session, 'a'.repeat(100_000))
  await platform.idle(session, 2)
  const member = { author: { id: 'alice' }, message_id: 'spoken', text: 'What did I say?' }
  assert.equal((await c('POST', `${base}/${session}/messages`, { ...member, spoken: true })).status, 202)
  await platform.idle(session, 3)
  const requests = platform.completions.filter((x) => x.session === session).slice(2)
  assert.ok(requests.length >= 2)
  await platform.wait('the compaction', () => platform.of(session, 'context.compacted').length)
  for (const { body } of requests) {
    assert.equal(body.model, 'anthropic/claude-haiku-5-5')
    assert.equal(body.reasoning_effort, 'none')
  }
})

test('a missing spoken model rejects the message without starting a turn or blocking typed input', async (t) => {
  const { call: c, host } = await startHost({ spare: 0 })
  t.after(() => host.close())
  const session = 'voice-missing'
  const base = `/s/${session}/v1/sessions`
  const spec = platform.spec(session, { instructions_scope: 'member:alice' })
  assert.equal((await c('POST', base, spec)).status, 201)
  platform.reply = () => 'Here.'
  const member = { author: { id: 'alice' }, message_id: 'spoken', text: 'Are you there?' }
  const response = await c('POST', `${base}/${session}/messages`, { ...member, spoken: true })
  assert.equal(response.status, 400)
  assert.match(response.body.error, /anthropic\/claude-haiku-5-5/)
  assert.equal((await say(c, session, 'Typed instead')).status, 202)
  await platform.idle(session)
  assert.equal(platform.of(session, 'turn.started').length, 1)
  assert.deepEqual(platform.of(session, 'message.context').map((x) => x.payload.text), ['Typed instead'])
  const requests = platform.completions.filter((x) => x.session === session)
  assert.deepEqual(requests.map((x) => x.body.model), [spec.model])
  assert.deepEqual(texts(requests[0].body), ['user: Typed instead'])
})

// The model and the effort of each request, and whether it carries the note on
// how an answer that is read out is written.
const asked = (session) => platform.completions.filter((x) => x.session === session).map(({ body }) => ({
  model: body.model, effort: body.reasoning_effort, note: JSON.stringify(body.messages).includes('spoken in a call'),
}))
const HAIKU = { model: 'anthropic/claude-haiku-5-5', effort: 'none', note: true }

for (const mode of ['default', 'bypassPermissions']) {
  test(`a spoken message is answered in the conversation's ordinary turn under ${mode} (#2884)`, async (t) => {
    const { call: c, host } = await startHost({ spare: 0 })
    const session = 'voice-' + mode
    const base = `/s/${session}/v1/sessions`
    const post = (action, body) => c('POST', `${base}/${session}/${action}`, body)
    const before = platform.tools
    const path = '/v1/mcp/org/google-workspace'
    platform.serverTools.set(path, [{ ...before[0], name: 'create_event' }])
    t.after(async () => { platform.tools = before; platform.serverTools.delete(path); await host.close() })
    platform.tools = ['delegate', 'save_memory', 'give_to_group'].map((name) => ({
      name, description: name, inputSchema: { type: 'object', properties: { brief: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } } },
    }))
    const spec = voiceSpec(session, { effort: 'high', permission_mode: mode, append_system_prompt: 'You are Toni.' })
    spec.mcp_servers['google-workspace'] = { type: 'http', url: platform.url + path }
    assert.equal((await c('POST', base, spec)).status, 201)
    const args = { brief: 'Write the offer.', files: ['notes.md'] }
    platform.reply = (body) => body.messages.at(-1).role === 'tool' || texts(body).at(-1).includes('Hello') ? 'I am on it.' : { tool: 'mcp__zwrm__delegate', args }

    const around = { turn_time: 'Tuesday, 2026-12-15 23:59:55 UTC+01:00 (Europe/Berlin)', author: { id: 'alice' } }
    assert.equal((await post('messages', { ...around, text: 'Hello' })).status, 202)
    await platform.idle(session)
    const said = { ...around, message_id: 'said', text: 'Write the offer', about: 'Work waits in RED-FOX.', start: 'Open: the invoice', spoken: true }
    assert.deepEqual((await post('messages', said)).body, { queued: true, start_placed: true })
    assert.equal((await post('messages', said)).body.duplicate, true)
    if (mode === 'default') {
      const q = await platform.wait('permission', () => platform.of(session, 'permission.request')[0])
      assert.deepEqual([q.payload.tool_name, q.payload.input], ['mcp__zwrm__delegate', args])
      assert.equal(platform.toolCalls.filter((x) => x.session === session).length, 0)
      await post('permissions/' + q.payload.request_id, { behavior: 'allow' })
    }
    await platform.idle(session, 2)

    // Handed on during the call, once, exactly as the model asked for it.
    assert.deepEqual(platform.toolCalls.filter((x) => x.session === session).map((x) => [x.name, x.arguments]), [['delegate', args]])
    const [typed, first, second] = platform.completions.filter((x) => x.session === session).map((x) => x.body)
    assert.deepEqual(asked(session), [{ model: spec.model, effort: 'high', note: false }, HAIKU, HAIKU])
    // pi names the model there too.
    const instructions = (body) => body.messages[0].content.replace(/<model>[^]*<\/model>/, '')
    for (const body of [first, second]) {
      assert.deepEqual(body.tools, typed.tools, 'the same tools as in writing')
      assert.equal(instructions(body), instructions(typed), 'the same instructions')
      assert.doesNotMatch(JSON.stringify(body), /<voice>|follow-up|after the call/i)
    }
    const words = texts(first).at(-1)
    assert.match(words, /spoken in a call/)
    assert.match(words, /Open: the invoice[^]*Work waits in RED-FOX\.[^]*Write the offer$/)

    const context = platform.of(session, 'message.context')[1]
    assert.deepEqual([context.payload.text, context.payload.source, context.payload.message_id], ['Write the offer', 'voice', 'said'])
    const parts = platform.of(session, 'sdk.partial').filter((e) => e.payload.input_id === 'said')
    assert.deepEqual(parts.map((e) => e.payload.voice_part), parts.map((_, i) => i + 1))
    const answer = platform.of(session, 'sdk.assistant').at(-1).payload
    assert.deepEqual([answer.input_id, answer.input_end], ['said', 'answered'])
    assert.equal(platform.of(session, 'sdk.result').at(-1).payload.input_id, 'said')

    // The conversation goes on as if it had been typed, on its own model.
    assert.equal((await post('messages', { ...around, text: 'Hello again' })).status, 202)
    await platform.idle(session, 3)
    const after = platform.completions.at(-1).body
    assert.deepEqual(asked(session).at(-1), { model: spec.model, effort: 'high', note: false })
    assert.match(texts(after).join('\n'), /Write the offer/)
    assert.doesNotMatch(JSON.stringify(platform.transcripts.get(session)), /spoken in a call/)
  })
}

test('a spoken message needs an id, and so does stopping its answer (#2884)', async (t) => {
  const { call: c, host } = await startHost({ spare: 0 })
  t.after(() => host.close())
  const base = '/s/fenced/v1/sessions'
  const post = (action, body) => c('POST', `${base}/fenced/${action}`, body)
  await c('POST', base, voiceSpec('fenced'))
  assert.equal((await post('messages', { text: 'Hello', spoken: true })).status, 400)
  assert.equal((await post('interrupt-spoken', {})).status, 400)
  assert.equal((await post('interrupt-spoken', { message_id: 'late' })).body.interrupted, false)
  assert.equal(platform.of('fenced', 'message.context').length, 0)
})

test('spoken and typed messages wait for each other and each is answered as what it is (#2884)', async (t) => {
  const { call: c, host } = await startHost({ spare: 0 })
  t.after(() => host.close())
  const session = 'voice-queue'
  const base = `/s/${session}/v1/sessions`
  const post = (action, body) => c('POST', `${base}/${session}/${action}`, body)
  const spec = voiceSpec(session, { effort: 'high', permission_mode: 'default' })
  assert.equal((await c('POST', base, spec)).status, 201)
  platform.reply = (body) => texts(body).at(-1).includes('Look') && body.messages.at(-1).role !== 'tool' ? { tool: 'mcp__zwrm__lookup' } : 'Yes.'
  await post('messages', { message_id: 'typed', text: 'Look it up' })
  const q = await platform.wait('permission', () => platform.of(session, 'permission.request')[0])
  await post('messages', { message_id: 'first', text: 'Order paper', spoken: true })
  await post('messages', { message_id: 'spoken', text: 'Are you there', spoken: true })
  await post('messages', { message_id: 'second', text: 'And this' })
  // Speaking on stops neither the turn under way nor one that waits.
  assert.equal((await post('interrupt-spoken', { message_id: 'first' })).body.interrupted, false)
  await post('permissions/' + q.payload.request_id, { behavior: 'allow' })
  await platform.wait('four answers', () => platform.of(session, 'sdk.assistant').filter((e) => e.payload.input_end).length === 4)
  await platform.idle(session)
  assert.deepEqual(platform.of(session, 'sdk.assistant').filter((e) => e.payload.input_end).map((e) => e.payload.input_id), ['typed', 'first', 'spoken', 'second'])
  const own = { model: spec.model, effort: 'high', note: false }
  assert.deepEqual(asked(session), [own, own, HAIKU, HAIKU, own])
})

test('what comes in during a call is answered on the chat\'s own model, for reading out (#2884)', async (t) => {
  const { call: c, host } = await startHost({ spare: 0 })
  t.after(() => host.close())
  const session = 'voice-readout'
  const base = `/s/${session}/v1/sessions`
  const post = (action, body) => c('POST', `${base}/${session}/${action}`, body)
  const spec = voiceSpec(session, { effort: 'high' })
  assert.equal((await c('POST', base, spec)).status, 201)
  platform.reply = () => 'The boxes are sorted.'
  await post('messages', { message_id: 'result', text: 'Task done', source: 'platform', platform_kind: 'task results', read_out: true })
  await platform.idle(session)
  await post('messages', { message_id: 'later', text: 'Task done', source: 'platform', platform_kind: 'task results' })
  await platform.wait('two answers', () => platform.of(session, 'sdk.assistant').length === 2)
  await platform.idle(session)
  assert.deepEqual(platform.of(session, 'sdk.assistant').map((e) => [e.payload.input_id, e.payload.read_out]), [['result', true], ['later', undefined]])
  const [during, after] = asked(session)
  assert.deepEqual([during.model, during.effort, after], [spec.model, 'high', { model: spec.model, effort: 'high', note: false }])
  const [first, second] = platform.completions.filter((x) => x.session === session).map((x) => JSON.stringify(x.body.messages))
  assert.match(first, /in a call with you right now, and what you write to them is read out/)
  assert.doesNotMatch(first, /This message was spoken/)
  assert.doesNotMatch(second, /in a call with you/)
})

test('stopping a spoken message leaves what was written meanwhile, and a late stop touches nothing (#2884)', async (t) => {
  const { call: c, host } = await startHost({ spare: 0 })
  t.after(() => host.close())
  const session = 'interrupt-voice'
  const base = `/s/${session}/v1/sessions`
  const post = (action, body) => c('POST', `${base}/${session}/${action}`, body)
  const spec = voiceSpec(session, { effort: 'high', permission_mode: 'default' })
  assert.equal((await c('POST', base, spec)).status, 201)
  let answer
  const thinking = new Promise((resolve) => { answer = resolve })
  t.after(() => answer('Late.'))
  platform.reply = (body) => body.messages.at(-1).role === 'tool' ? 'Done.' : texts(body).at(-1).includes('Find it') ? thinking : { tool: 'mcp__zwrm__lookup' }
  await post('messages', { message_id: 'spoken', text: 'Find it', spoken: true })
  await platform.wait('the call to the model', () => asked(session).length === 1)
  assert.equal((await post('messages', { message_id: 'typed', text: 'A correction' })).status, 202)
  assert.equal((await post('interrupt-spoken', { message_id: 'other' })).body.interrupted, false)
  assert.equal((await post('interrupt-spoken', { message_id: 'spoken' })).body.interrupted, true)
  const question = await platform.wait('the next question', () => platform.of(session, 'permission.request')[0])
  assert.equal((await post('interrupt-spoken', { message_id: 'spoken' })).body.interrupted, false)
  await post('permissions/' + question.payload.request_id, { behavior: 'allow' })
  await platform.idle(session)
  const turns = platform.of(session, 'turn.completed').map((x) => x.payload)
  assert.deepEqual(turns.map((x) => [x.status, x.canceled_inputs]), [['interrupted', ['spoken']], ['completed', undefined]])
  assert.equal(platform.of(session, 'sdk.result').at(-1).payload.input_id, 'typed')
  const own = { model: spec.model, effort: 'high', note: false }
  assert.deepEqual(asked(session), [HAIKU, own, own])
  assert.equal(platform.toolCalls.filter((x) => x.session === session).length, 1)
})

test('speaking leaves a request that waits for the person as it is, and waits behind it (#2884)', async (t) => {
  const { call: c, host } = await startHost({ spare: 0 })
  t.after(() => host.close())
  const session = 'voice-approval'
  const base = `/s/${session}/v1/sessions`
  const post = (action, body) => c('POST', `${base}/${session}/${action}`, body)
  assert.equal((await c('POST', base, voiceSpec(session, { effort: 'high', permission_mode: 'default' }))).status, 201)
  platform.reply = (body) => body.messages.at(-1).role === 'tool' ? 'Sent.' : texts(body).at(-1).includes('Send it') ? { tool: 'mcp__zwrm__lookup' } : 'All right.'
  await post('messages', { message_id: 'spoken', text: 'Send it', spoken: true })
  const q = await platform.wait('permission', () => platform.of(session, 'permission.request')[0])
  const stopped = (await post('interrupt-spoken', { message_id: 'spoken' })).body
  assert.deepEqual([stopped.interrupted, stopped.waiting], [false, true])
  assert.equal((await post('messages', { message_id: 'yes', text: 'Yes please', spoken: true })).status, 202)
  await platform.wait('the words', () => platform.of(session, 'message.context').length === 2)
  assert.equal(platform.of(session, 'permission.decision').length, 0)
  assert.equal(platform.of(session, 'session.status').at(-1).payload.state, 'blocked')
  assert.equal((await post('permissions/' + q.payload.request_id, { behavior: 'allow' })).status, 200)
  await platform.wait('two answers', () => platform.of(session, 'sdk.assistant').filter((e) => e.payload.input_end).length === 2)
  await platform.idle(session)
  assert.deepEqual(platform.of(session, 'sdk.assistant').filter((e) => e.payload.input_end).map((e) => e.payload.input_id), ['spoken', 'yes'])
  assert.equal(platform.toolCalls.filter((x) => x.session === session).length, 1)
})
