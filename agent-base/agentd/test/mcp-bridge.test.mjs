// Bridge tests (#1065): the pure translators plus a live round-trip against
// an in-process MCP server over the SDK's InMemoryTransport — no HTTP, no
// API keys. The round-trip pins the contract the platform relies on: tool
// naming (mcp__<slug>__<tool>, the escalation-matching convention), JSON
// Schema pass-through, text/error result mapping.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { z } from 'zod'
import { TOOL_CALL_META, mapMCPResult, toolDefinitionFor } from '../drivers/mcp-bridge.mjs'

test('mapMCPResult maps text content and empty results', () => {
  const r = mapMCPResult({ content: [{ type: 'text', text: 'hello' }] })
  assert.deepEqual(r, { content: [{ type: 'text', text: 'hello' }], details: null })
  assert.deepEqual(mapMCPResult({ content: [] }).content, [{ type: 'text', text: '' }])
})

test('mapMCPResult throws on isError so pi renders a tool error', () => {
  assert.throws(
    () => mapMCPResult({ isError: true, content: [{ type: 'text', text: 'boom' }] }),
    /boom/,
  )
})

test('toolDefinitionFor uses the escalation naming convention and passes schema through', () => {
  const def = toolDefinitionFor('github', {
    name: 'create_issue',
    description: 'Create an issue',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
  }, async () => ({ content: [] }))
  assert.equal(def.name, 'mcp__github__create_issue')
  assert.equal(def.parameters.properties.title.type, 'string')
  assert.ok(def.description.includes('Create an issue'))
})

test('bridged tool round-trips through a real MCP client/server pair', async () => {
  const server = new McpServer({ name: 'test-upstream', version: '1.0' })
  server.tool('echo', 'Echo the input', { text: z.string() }, async ({ text }) => ({
    content: [{ type: 'text', text: `echo: ${text}` }],
  }))
  server.tool('explode', 'Always errors', {}, async () => ({
    isError: true,
    content: [{ type: 'text', text: 'kaboom' }],
  }))

  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  await server.connect(serverT)
  const client = new Client({ name: 'bridge-test', version: '1.0' })
  await client.connect(clientT)

  const listed = await client.listTools()
  const call = (name, args) => client.callTool({ name, arguments: args || {} })
  const defs = listed.tools.map((t) => toolDefinitionFor('up', t, call))
  const echo = defs.find((d) => d.name === 'mcp__up__echo')
  const explode = defs.find((d) => d.name === 'mcp__up__explode')
  assert.ok(echo && explode, 'both tools bridged')

  const res = await echo.execute('tc1', { text: 'hi' })
  assert.deepEqual(res.content, [{ type: 'text', text: 'echo: hi' }])

  await assert.rejects(() => explode.execute('tc2', {}), /kaboom/)

  await client.close()
})

// ---- HTTP-level contract tests (#1072 review): the platform depends on the
// bearer riding EVERY request and on a stateless JSON server (405 on GET)
// being tolerated — pin both against a real HTTP server.

import { createServer } from 'node:http'
import { buildBridgedTools, isConnectionError, patientFetch } from '../drivers/mcp-bridge.mjs'

const PING = { name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }

function statelessMCPServer(requests = [], { tools = [PING], instructions } = {}) {
  return createServer((req, res) => {
    requests.push({ method: req.method, auth: req.headers.authorization || '', ua: req.headers['user-agent'] || '' })
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      return res.end()
    }
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const msg = JSON.parse(body)
      requests.at(-1).msg = msg
      if (msg.id === undefined) {
        res.writeHead(202)
        return res.end()
      }
      const result =
        msg.method === 'initialize'
          ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 't', version: '1' }, ...(instructions ? { instructions } : {}) }
          : msg.method === 'tools/list'
            ? { tools }
            : { content: [{ type: 'text', text: 'pong' }] }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
    })
  })
}

test('bearer rides every request; dead servers degrade; abort rejects fast', async () => {
  const requests = []
  const srv = statelessMCPServer(requests)
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${srv.address().port}/mcp`
  const logs = []

  const bridge = await buildBridgedTools({
    dead: { type: 'http', url: 'http://127.0.0.1:9/nope' },
    skipme: { type: 'stdio', command: 'x' },
    svc: { type: 'http', url, headers: { Authorization: 'Bearer sekrit' } },
  }, (m) => logs.push(m))

  try {
    // Only the live server's tool bridged; the dead one degraded loudly.
    assert.deepEqual(bridge.tools.map((t) => t.name), ['mcp__svc__ping'])
    assert.ok(logs.some((l) => l.includes('dead') && l.includes('skipping')), `logs: ${logs}`)

    const res = await bridge.tools[0].execute('tc', {})
    assert.deepEqual(res.content, [{ type: 'text', text: 'pong' }])

    // The security-load-bearing contract: EVERY request to the platform
    // carried the bearer (POST initialize/list/call and any GET probe).
    assert.ok(requests.length >= 3, `requests: ${requests.length}`)
    for (const r of requests) {
      assert.equal(r.auth, 'Bearer sekrit', `missing bearer on ${r.method}`)
      // And names agentd, so the gateway's safety alerts (#2132) don't take
      // the agent's own harness for a script.
      assert.match(r.ua, /^zwrm-agentd\/\d+\.\d+\.\d+ \(pi\)$/, `user agent on ${r.method}: ${r.ua}`)
    }

    // A pre-aborted signal rejects without touching the upstream again.
    const before = requests.length
    await assert.rejects(() => bridge.tools[0].execute('tc2', {}, AbortSignal.abort()))
    assert.equal(requests.length, before, 'aborted call must not reach the server')
  } finally {
    bridge.close()
    srv.close()
  }
})

test('a server that refuses a request as one too many keeps its tools, and a call is sent once', async () => {
  const requests = []
  const inner = statelessMCPServer(requests)
  let refuse = 2
  let refused = 0
  const srv = createServer((req, res) => {
    if (refuse > 0 && req.method === 'POST') {
      refuse--
      refused++
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' })
      return res.end('{"error":"rate limit exceeded"}')
    }
    inner.emit('request', req, res)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${srv.address().port}/mcp`
  const bridge = await buildBridgedTools({ svc: { type: 'http', url, headers: { Authorization: 'Bearer t' } } }, () => {})
  try {
    assert.deepEqual(bridge.tools.map((t) => t.name), ['mcp__svc__ping'])
    assert.equal(refused, 2)
    refuse = 1
    await assert.rejects(() => bridge.tools[0].execute('tc', {}), /rate limit exceeded/)
    assert.equal(refused, 3)
    assert.ok(!requests.some((r) => r.msg?.method === 'tools/call'), 'a refused call is not sent again')
  } finally {
    bridge.close()
    srv.close()
  }
})

test('patientFetch waits only for a refusal that names a short wait, and only while there are waits left', async () => {
  const run = async (status, retryAfter, { waits = 3, init } = {}) => {
    const waited = []
    const room = { waits }
    let sent = 0
    const answer = () => { sent++; return new Response('x', { status, headers: retryAfter ? { 'retry-after': retryAfter } : {} }) }
    const patient = patientFetch(room, answer, async (ms) => { waited.push(ms) })
    const res = await patient('http://x', init)
    await patient('http://y')
    return [res.status, sent, waited]
  }
  assert.deepEqual(await run(200, '1'), [200, 2, []])
  assert.deepEqual(await run(503, '1'), [503, 2, []])
  assert.deepEqual(await run(429), [429, 2, []])
  assert.deepEqual(await run(429, '60'), [429, 2, []])
  // Three waits for both requests together, not for each.
  assert.deepEqual(await run(429, '1'), [429, 5, [1000, 1000, 1000]])
  assert.deepEqual(await run(429, '1', { waits: 0 }), [429, 2, []])
  await assert.rejects(run(429, '1', { init: { signal: AbortSignal.abort() } }))
})

test('the platform alone hears which call of the model a request makes (#2823)', async () => {
  const seen = { zwrm: [], other: [] }
  const servers = Object.values(seen).map((requests) => statelessMCPServer(requests))
  await Promise.all(servers.map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))))
  const [zwrm, other] = servers.map((s) => ({ type: 'http', url: `http://127.0.0.1:${s.address().port}/mcp` }))
  const bridge = await buildBridgedTools({ zwrm, other }, () => {})
  const meta = (requests) => requests.filter((r) => r.msg?.method === 'tools/call').map((r) => r.msg.params._meta?.[TOOL_CALL_META])
  try {
    for (const t of bridge.tools) await t.execute('toolu_1', {})
    await bridge.tools.find((t) => t.name === 'mcp__zwrm__ping').execute('toolu_2', {})
    assert.deepEqual(meta(seen.zwrm), ['toolu_1', 'toolu_2'])
    assert.deepEqual(meta(seen.other), [undefined])
  } finally {
    bridge.close()
    servers.forEach((s) => s.close())
  }
})

test('mutating cfg.headers rotates the bearer on a LIVE bridge (#1363)', async () => {
  // The gateway-token refresh endpoint swaps the platform credential by
  // mutating the spec's header objects in place; the bridge must hold them
  // by reference (no defensive copy in connectServer) or every bridged tool
  // stays pinned to the expired create-time token. This pins that contract
  // at the HTTP level: same client, no reconnect, new bearer on the wire.
  const requests = []
  const srv = statelessMCPServer(requests)
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${srv.address().port}/mcp`
  const cfg = { type: 'http', url, headers: { Authorization: 'Bearer stale' } }

  const bridge = await buildBridgedTools({ svc: cfg }, () => {})
  try {
    await bridge.tools[0].execute('tc1', {})
    assert.ok(requests.every((r) => r.auth === 'Bearer stale'))

    cfg.headers.Authorization = 'Bearer fresh'
    const before = requests.length
    await bridge.tools[0].execute('tc2', {})
    const after = requests.slice(before)
    assert.ok(after.length > 0, 'second call reached the server')
    for (const r of after) {
      assert.equal(r.auth, 'Bearer fresh', `stale bearer survived on ${r.method}`)
    }
  } finally {
    bridge.close()
    srv.close()
  }
})

test('isConnectionError gates the retry: transport death yes, timeout/server errors no', () => {
  assert.ok(isConnectionError(new Error('fetch failed')))
  assert.ok(isConnectionError(new Error('socket hang up')))
  assert.ok(isConnectionError({ code: -32000, message: 'Connection closed' }))
  assert.ok(!isConnectionError({ code: -32001, message: 'Request timed out' }))
  assert.ok(!isConnectionError(new Error('MCP error -32602: invalid params')))
  assert.ok(!isConnectionError(new Error('upstream exploded')))
})

test('stdio servers (#1676): spawned with manifest env + session cwd, images survive', async () => {
  const { connectServers } = await import('../drivers/mcp-bridge.mjs')
  const { fileURLToPath } = await import('node:url')
  const os = await import('node:os')
  const fixture = fileURLToPath(new URL('./fixtures/stdio-mcp-server.mjs', import.meta.url))
  const cwd = await import('node:fs').then((fs) => fs.realpathSync(os.tmpdir()))
  const logs = []
  const bridge = await connectServers({
    local: { type: 'stdio', command: process.execPath, args: [fixture, '--flag'], env: { FIXTURE_MARKER: 'm1' } },
    bogus: { type: 'stdio' },
  }, (m) => logs.push(m), { cwd })
  try {
    assert.deepEqual(bridge.entries.map((e) => e.slug), ['local'], 'a command-less stdio entry is skipped')
    const entry = bridge.entries[0]
    assert.deepEqual(entry.tools.map((t) => t.name).sort(), ['snap', 'whereami'])
    const where = JSON.parse((await entry.call('whereami', {})).content[0].text)
    assert.deepEqual(where, { marker: 'm1', cwd, argv: ['--flag'] })
    const def = toolDefinitionFor('local', entry.tools.find((t) => t.name === 'snap'), entry.call)
    assert.equal(def.name, 'mcp__local__snap')
    assert.deepEqual((await def.execute('id', {})).content, [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }])
  } finally {
    bridge.close()
  }
})

// ---- Deferred connector tools (#2026): servers past the budget are left out
// of pi's declared tools and loaded with tool_search.

import {
  deferredServers,
  deferredToolsSection,
  TOOL_BUDGET_MAX_CHARS,
  TOOL_BUDGET_MIN_CHARS,
  toolBudgetChars,
} from '../drivers/mcp-bridge.mjs'

const toolOfSize = (name, chars) => ({ name, description: 'x'.repeat(chars), inputSchema: { type: 'object', properties: {} } })

test('toolDefinitionFor marks a deferred tool and names its namespace', () => {
  const call = async () => ({ content: [] })
  const direct = toolDefinitionFor('crm', { name: 'find' }, call)
  assert.equal(direct.exposure, undefined)
  assert.equal(direct.namespace, undefined)
  const deferred = toolDefinitionFor('crm', { name: 'find' }, call, { deferred: true })
  assert.equal(deferred.name, 'mcp__crm__find')
  assert.equal(deferred.exposure, 'deferred')
  assert.deepEqual(deferred.namespace, { name: 'mcp__crm' })
})

test('the budget is a tenth of the context window, within its bounds', () => {
  assert.equal(toolBudgetChars(undefined), TOOL_BUDGET_MIN_CHARS)
  assert.equal(toolBudgetChars(32_000), TOOL_BUDGET_MIN_CHARS)
  assert.equal(toolBudgetChars(262_144), 104_857)
  assert.equal(toolBudgetChars(1_050_000), TOOL_BUDGET_MAX_CHARS)
})

test('deferredServers declares connectors smallest first within the budget, never the platform or image servers', () => {
  const budget = 40_000
  const entries = [
    { slug: 'zwrm', type: 'http', tools: [toolOfSize('a', 3 * budget)] },
    { slug: 'browser', type: 'stdio', tools: [toolOfSize('b', 3 * budget)] },
    { slug: 'huge', type: 'http', tools: Array.from({ length: 300 }, (_, i) => toolOfSize(`t${i}`, 5000)) },
    { slug: 'small', type: 'http', tools: [toolOfSize('s', 1000)] },
    { slug: 'medium', type: 'http', tools: [toolOfSize('m', budget / 2)] },
    { slug: 'medium2', type: 'http', tools: [toolOfSize('m', budget / 2)] },
  ]
  // small and one medium fit; the second medium and huge do not.
  assert.deepEqual([...deferredServers(entries, budget)].sort(), ['huge', 'medium2'])
  assert.deepEqual([...deferredServers(entries.slice(0, 2).concat(entries[3]), budget)], [])
  assert.deepEqual([...deferredServers([], budget)], [])
})

test('deferredToolsSection names the deferred servers and the tools of small ones, or nothing', () => {
  assert.equal(deferredToolsSection([]), undefined)
  assert.equal(deferredToolsSection(undefined), undefined)
  const section = deferredToolsSection([
    { slug: 'microsoft', tools: 323, instructions: 'Microsoft 365: mail, calendar and files.\nSecond line.' },
    { slug: 'front', tools: 2, names: ['mcp__front__read_conversation', 'mcp__front__reply'] },
  ])
  assert.match(section, /tool_search/)
  assert.match(section, /"not found"/)
  const lines = section.split('\n')
  assert.equal(lines[1], '- mcp__front (2 tools)')
  assert.equal(lines[2], '  mcp__front__read_conversation, mcp__front__reply')
  assert.equal(lines[3], '- mcp__microsoft (323 tools): Microsoft 365: mail, calendar and files.')
  const many = deferredToolsSection(Array.from({ length: 200 }, (_, i) => ({
    slug: `server-${i}`, tools: 30, names: Array.from({ length: 30 }, (_, j) => `mcp__server-${i}__tool_${j}`), instructions: 'y'.repeat(500),
  })))
  assert.ok(many.length <= 4096, `section is ${many.length} chars`)
  assert.match(many.split('\n').at(-1), /^- … \d+ more; find their tools with tool_search$/)
})

test('buildBridgedTools defers a server past the budget and reports it', async () => {
  const big = statelessMCPServer([], { tools: Array.from({ length: 50 }, (_, i) => toolOfSize(`op${i}`, 2000)), instructions: 'Microsoft 365 tools.' })
  const small = statelessMCPServer([], { tools: [toolOfSize('ping', 10)] })
  for (const s of [big, small]) await new Promise((r) => s.listen(0, '127.0.0.1', r))
  const logs = []
  const bridge = await buildBridgedTools({
    ms: { type: 'http', url: `http://127.0.0.1:${big.address().port}/mcp` },
    crm: { type: 'http', url: `http://127.0.0.1:${small.address().port}/mcp` },
  }, (m) => logs.push(m), { toolBudgetChars: TOOL_BUDGET_MIN_CHARS })
  try {
    const byName = new Map(bridge.tools.map((t) => [t.name, t]))
    assert.equal(byName.size, 51)
    assert.equal(byName.get('mcp__crm__ping').exposure, undefined)
    assert.equal(byName.get('mcp__ms__op0').exposure, 'deferred')
    assert.deepEqual(byName.get('mcp__ms__op0').namespace, { name: 'mcp__ms' })
    // 50 tools, more than LISTED_TOOLS_MAX: the section gives the count, not the names.
    assert.deepEqual(bridge.deferred, [{ slug: 'ms', tools: 50, instructions: 'Microsoft 365 tools.' }])
    assert.ok(logs.some((l) => l.includes('deferred behind tool_search: ms (50)')), `logs: ${logs}`)
  } finally {
    await bridge.close()
    big.close()
    small.close()
  }
})

test('the bridge names the harness it serves in its User-Agent (#2132)', async () => {
  const requests = []
  const srv = statelessMCPServer(requests)
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${srv.address().port}/mcp`
  const bridge = await buildBridgedTools({ svc: { type: 'http', url, headers: { Authorization: 'Bearer x' } } }, () => {}, { harness: 'codex' })
  try {
    assert.ok(requests.length > 0)
    for (const r of requests) assert.match(r.ua, /^zwrm-agentd\/\d+\.\d+\.\d+ \(codex\)$/)
  } finally {
    bridge.close()
    srv.close()
  }
})
