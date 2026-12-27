// A stand-in for what a session host reaches (#2474): the control plane's
// event and transcript routes, its MCP endpoint and model gateway, and the
// metadata service's identity route. Everything it was asked is recorded, so
// the tests can check who asked for what with which identity.

import { createServer } from 'node:http'

const chunk = (delta, finish = null, usage) => `data: ${JSON.stringify({
  id: 'c', object: 'chat.completion.chunk', created: 1, model: 'test/model',
  choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }],
  ...(usage ? { usage } : {}),
})}\n\n`

export class FakePlatform {
  constructor() {
    this.events = new Map() // session -> events
    this.transcripts = new Map() // session -> entries (JSON strings)
    this.completions = [] // { session, body }
    this.identities = [] // sessions asked for
    this.toolCalls = []
    this.serverTools = new Map() // MCP path -> tools, for sessions with multiple servers
    this.requests = [] // { method, url, headers }
    this.refuse = new Set() // sessions whose identity is refused
    this.workspace = false // whether a machine has an identity without a session: an agent's own computer
    // reply(body) -> string | { tool, args, text } (text is written before the call) | { cut: string } (an answer cut off
    // at its length) | { refuse: string } (an HTTP 400) | Promise of any
    this.reply = () => 'Hello.'
    this.wordMs = 0 // between two words of an answer
    this.tools = [{ name: 'lookup', description: 'Looks something up', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }]
  }

  async start() {
    this.server = createServer((req, res) => void this.handle(req, res))
    await new Promise((r) => this.server.listen(0, '127.0.0.1', r))
    this.url = `http://127.0.0.1:${this.server.address().port}`
    return this
  }

  async stop() {
    this.server.closeAllConnections()
    await new Promise((r) => this.server.close(r))
  }

  spec(session, extra = {}) {
    const { hosted, ...rest } = extra
    return {
      session_id: session,
      callback_url: `${this.url}/v1/internal/agent-sessions/${session}/events`,
      harness: 'pi',
      model: 'test/model',
      interactive: true,
      permission_mode: 'bypassPermissions',
      append_system_prompt: 'You answer questions about the town.',
      mcp_servers: { zwrm: { type: 'http', url: `${this.url}/mcp/${session}` } },
      ...rest,
      hosted: {
        transcript_url: `${this.url}/v1/internal/agent-sessions/${session}/transcript`,
        pi_models: JSON.stringify({ providers: { zwrm: { baseUrl: 'http://127.0.0.1:9925/gateway', api: 'openai-completions', apiKey: '$ZWRM_GATEWAY_TOKEN', models: [{ id: 'test/model', name: 'Test', input: ['text'], contextWindow: 100000, maxTokens: 1000, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] } } }),
        ...hosted,
      },
    }
  }

  of(session, type) { return (this.events.get(session) || []).filter((e) => e.type === type) }

  async wait(what, check, ms = 10_000) {
    const deadline = Date.now() + ms
    for (;;) {
      const got = check()
      if (got) return got
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await new Promise((r) => setTimeout(r, 20))
    }
  }

  // idle waits until the session reported idle after its n-th result.
  idle(session, n = 1) {
    return this.wait(`answer ${n} of ${session}`, () => {
      const all = this.events.get(session) || []
      return this.of(session, 'sdk.result').length >= n && all.filter((e) => e.type === 'session.status').at(-1)?.payload.state === 'idle'
    })
  }

  async handle(req, res) {
    this.requests.push({ method: req.method, url: req.url, headers: req.headers })
    const url = new URL(req.url, this.url)
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    const chunks = []
    for await (const c of req) chunks.push(c)
    let body = null
    try { body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString()) : null } catch {}

    let m = url.pathname.match(/^\/agent\/identity\/([^/]+)(?:\/([^/]+))?$/)
    if (m) {
      this.identities.push({ machine: m[1], session: m[2] || '' })
      if (!m[2] && this.workspace) m[2] = 'workspace'
      if (!m[2] || this.refuse.has(m[2])) return json(403, { error: 'refused' })
      const now = Math.floor(Date.now() / 1000)
      return json(200, { token: `zwai1.${m[2]}`, issued_at: now, expires_at: now + 3600 })
    }
    const session = (req.headers.authorization || '').replace('Bearer zwai1.', '')
    if (!session) return json(401, { error: 'no identity' })

    m = url.pathname.match(/^\/v1\/internal\/agent-sessions\/([^/]+)\/(events|transcript)$/)
    if (m && m[1] !== session) return json(403, { error: 'another session' })
    if (m?.[2] === 'events') {
      if (this.holdEvents?.has(session)) return json(503, { error: 'not now' })
      const list = this.events.get(session) || []
      for (const e of body.events) if (!list.some((x) => x.seq === e.seq)) list.push(e)
      this.events.set(session, list)
      return json(200, {})
    }
    if (m?.[2] === 'transcript') {
      const delay = this.transcriptDelay?.(session)
      if (delay) await new Promise((r) => setTimeout(r, delay))
      const stored = this.transcripts.get(session) || []
      if (req.method === 'GET') return json(200, { entries: stored.slice(Number(url.searchParams.get('after'))), more: false })
      // What is already there is taken as sent again, if it is the same.
      const overlap = stored.slice(body.after)
      if (body.after > stored.length || overlap.some((e, i) => e !== body.entries[i])) return json(409, { error: 'another process took over' })
      this.transcripts.set(session, [...stored.slice(0, body.after), ...body.entries])
      if (this.saveFails?.(session)) return res.destroy()
      return json(200, {})
    }
    if (url.pathname.startsWith('/mcp/') || this.serverTools.has(url.pathname)) {
      if (req.method !== 'POST') return json(405, {})
      if (body.method === 'initialize') return json(200, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'zwrm', version: '1' } } })
      if (body.method === 'tools/list') return json(200, { jsonrpc: '2.0', id: body.id, result: { tools: this.serverTools.get(url.pathname) ?? this.tools } })
      if (body.method === 'tools/call') {
        this.toolCalls.push({ session, ...body.params })
        const content = this.toolResult?.(body.params, session) || [{ type: 'text', text: `looked up for ${session}` }]
        return json(200, { jsonrpc: '2.0', id: body.id, result: { content } })
      }
      return res.writeHead(202).end()
    }
    if (url.pathname === '/v1/openai/chat/completions') {
      this.completions.push({ session, body })
      const answer = await this.reply(body, session)
      if (answer.refuse) return json(400, { error: { message: answer.refuse } })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (typeof answer === 'string') {
        for (const word of answer.split(/(?<= )/)) {
          res.write(chunk({ role: 'assistant', content: word }))
          if (this.wordMs) await new Promise((r) => setTimeout(r, this.wordMs))
        }
        res.write(chunk({}, 'stop'))
      } else if (answer.cut !== undefined) {
        res.write(chunk({ role: 'assistant', content: answer.cut }))
        res.write(chunk({}, 'length'))
      } else {
        if (answer.text) res.write(chunk({ role: 'assistant', content: answer.text }))
        res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${this.completions.length}`, type: 'function', function: { name: answer.tool, arguments: JSON.stringify(answer.args || {}) } }] }))
        res.write(chunk({}, 'tool_calls'))
      }
      const promptTokens = this.promptTokens ?? 100
      res.write(chunk(null, null, { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 }))
      return res.end('data: [DONE]\n\n')
    }
    json(404, { error: `no route ${url.pathname}` })
  }
}
