// What a conversation without a computer keeps and when its process ends
// (#2474), apart from the daemon around it (session-host.test.mjs).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CURRENT_SESSION_VERSION } from '@earendil-works/pi-coding-agent'
import { CredentialBroker } from '../credential-broker.mjs'
import { hostedPath, IdleRelease, Transcript } from '../hosted.mjs'

// A broker whose answers the test writes; what isn't written is a 200.
function stub(answers = []) {
  const calls = []
  return {
    calls,
    request: async (url, init, session) => {
      calls.push({ url, session, body: init.body ? JSON.parse(init.body) : null })
      const a = answers.shift() ?? { body: {} }
      if (a instanceof Error) throw a
      return new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200 })
    },
  }
}
const transcript = (broker, opts = {}) => new Transcript({ url: 'http://p/t', sessionId: 's', broker, retryMs: 1, ...opts })

test('stored conversations are in pi\'s session format 3', () => {
  // The control plane only ever adds entries. A pi that migrates old ones on
  // load (a version higher than this) rewrites them in memory, and what it
  // then adds would no longer follow what is stored: such a bump has to
  // migrate the stored conversations too.
  assert.equal(CURRENT_SESSION_VERSION, 3)
})

test('a conversation is loaded in pages', async () => {
  const broker = stub([{ body: { entries: ['{"a":1}', '{"a":2}'], more: true } }, { body: { entries: ['{"a":3}'], more: false } }])
  const t = transcript(broker)
  assert.deepEqual(await t.load(), [{ a: 1 }, { a: 2 }, { a: 3 }])
  assert.deepEqual(broker.calls.map((c) => c.url), ['http://p/t?after=0', 'http://p/t?after=2'])
  assert.equal(t.unsaved, 0)
  assert.equal(await t.save(), true)
  assert.equal(broker.calls.length, 2, 'nothing new, nothing sent')
})

test('a conversation that cannot be loaded starts nothing', async () => {
  await assert.rejects(transcript(stub([{ status: 503 }])).load(), /503/)
  await assert.rejects(transcript(stub([{ body: {} }])).load(), /unknown form/)
})

test('what is new is sent once, in order, whoever asks meanwhile', async () => {
  const broker = stub()
  const t = transcript(broker)
  const entries = [{ n: 1 }]
  t.source = () => entries
  const first = t.save()
  entries.push({ n: 2 })
  await Promise.all([first, t.save(), t.save()])
  assert.equal(t.unsaved, 0)
  assert.deepEqual(broker.calls.flatMap((c) => c.body.entries), ['{"n":1}', '{"n":2}'])
  assert.deepEqual(broker.calls.map((c) => c.body.after), [0, 1])
})

test('a save that fails is sent again as it was', async () => {
  const broker = stub([new Error('reset'), { status: 503 }])
  const t = transcript(broker)
  t.source = () => [{ n: 1 }]
  assert.equal(await t.save(), true)
  assert.equal(broker.calls.length, 3)
  assert.deepEqual(broker.calls[2].body, broker.calls[0].body)
})

test('a platform that stays away leaves the rest for the next save', async () => {
  const broker = stub(Array.from({ length: 8 }, () => ({ status: 500 })))
  const t = transcript(broker)
  t.source = () => [{ n: 1 }]
  assert.equal(await t.save(), false)
  assert.equal(t.unsaved, 1, 'the process stays for it')
  assert.equal(await t.save(), true)
})

test('a conversation that went to another process or was deleted is left alone', async () => {
  for (const status of [403, 404, 409, 410]) {
    const broker = stub([{ status }])
    const t = transcript(broker)
    t.source = () => [{ n: 1 }]
    assert.equal(await t.save(), false)
    assert.equal(t.unsaved, 0, 'nothing keeps the process up')
    await t.save()
    assert.equal(broker.calls.length, 1)
  }
})

test("a screenshot of a person's own screen is not saved", async () => {
  const broker = stub()
  const t = transcript(broker)
  const image = { type: 'image', data: 'iVBORw0K', mimeType: 'image/png' }
  t.source = () => [{ type: 'message', message: { role: 'toolResult', toolName: 'mcp__device__screenshot_window', content: [image] } }]
  await t.save()
  assert.equal(broker.calls.length, 1)
  assert.ok(!JSON.stringify(broker.calls[0].body).includes('iVBORw0K'))
  assert.ok(t.source()[0].message.content[0] === image, 'the model still has it')
})

test('large entries go in batches', async () => {
  const broker = stub()
  const t = transcript(broker)
  const big = { text: 'x'.repeat(3 << 20) }
  t.source = () => [big, big, big]
  await t.save()
  assert.deepEqual(broker.calls.map((c) => [c.body.after, c.body.entries.length]), [[0, 1], [1, 1], [2, 1]])
})

test('a process reaches the platform and its identity by name, nothing else', () => {
  const where = { platformURL: 'https://zwrm.example', metadataURL: 'http://10.0.0.1:1338' }
  assert.equal(hostedPath('https://zwrm.example/v1/x?y=1', where), '/platform/v1/x?y=1')
  assert.equal(hostedPath('http://10.0.0.1:1338/agent/identity/m/s', where), '/identity')
  for (const url of ['http://10.0.0.1:1338/secrets/m', 'https://example.com/', 'http://zwrm.example/v1/x']) {
    assert.throws(() => hostedPath(url, where), /only reach the platform/)
  }
})

test('a process ends once idle long enough, and only once', () => {
  let now = 0
  let idle = 0
  const ended = []
  const r = new IdleRelease({ idleMs: 100, waitMs: 1000, idle: () => idle, waiting: () => 0, expire: () => assert.fail(), release: () => ended.push(now), now: () => now })
  now = 5000
  r.tick()
  assert.deepEqual(ended, [], 'something is going on')
  idle = 4950
  r.tick()
  assert.deepEqual(ended, [])
  now = 5050
  r.tick()
  r.tick()
  assert.deepEqual(ended, [5050])
})

test('a question lapses after its time', () => {
  let now = 0
  let since = 1
  let lapsed = 0
  const r = new IdleRelease({ idleMs: 100, waitMs: 1000, idle: () => 0, waiting: () => since, expire: () => { lapsed++; since = 0 }, release: () => assert.fail(), now: () => now })
  now = 900
  r.tick()
  assert.equal(lapsed, 0)
  now = 1001
  r.tick()
  r.tick()
  assert.equal(lapsed, 1)
  clearInterval(r.timer)
})

test('without a session there is no identity and no endpoint a CLI could find', async (t) => {
  const asked = []
  const fetchImpl = async (url) => {
    asked.push(String(url))
    const now = Math.floor(Date.now() / 1000)
    return Response.json({ token: 'zwai1.test.1', issued_at: now, expires_at: now + 3600 })
  }
  const broker = await new CredentialBroker({ metadataURL: 'http://m', platformURL: 'http://p', machineID: 'host', sessionOnly: true, fetchImpl }).start(0)
  t.after(() => broker.close())
  assert.equal(broker.url, '')
  await assert.rejects(broker.get(''), /no identity without a session/)
  assert.deepEqual(asked, [])
  await broker.activate({ session_id: 'one', harness: 'pi', mcp_servers: {} })
  assert.ok(asked.length > 0 && asked.every((u) => u === 'http://m/agent/identity/host/one'), asked.join())
})
