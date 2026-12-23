// VM identity lives in the host-attested metadata channel. The broker renews
// credentials; harness configurations receive session-bound loopback URLs.
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const MAX_REQUEST = 32 * 1024 * 1024
const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'authorization', 'cookie', 'x-api-key', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']

const EXPIRY_MARGIN_MS = 30_000

// A connector's server on the platform's gateway (/v1/mcp/{org}/{server}),
// whose REST face scripts reach through ZWRM_CONNECTORS_URL (see activate).
// The session's own tools and the device server are not gateway servers and
// have no REST face.
const GATEWAY_SERVER = /^\/v1\/mcp\/[^/]+\/[^/]+$/

// A harness's own requests to its vendor, carried through the platform when
// the workspace's organization hides personal data from model providers
// (#2169). The harness is pointed at the broker instead of at its vendor
// (ANTHROPIC_BASE_URL in the VM's environment, set by the control plane),
// on the stable port, so chats, runs and a harness someone starts in a
// terminal all go the same way. Only these calls exist here: anything else a
// harness sends to its base URL (Claude Code's HEAD /api/hello) is a 404.
export const VENDOR_BASE = { anthropic: '/anthropic' }
const VENDOR_ROUTES = new Map([
  ['/anthropic/v1/messages', '/v1/anthropic/v1/messages'],
  ['/anthropic/v1/messages/count_tokens', '/v1/anthropic/v1/messages/count_tokens'],
])
// On that hop Authorization is the workspace's identity for the platform,
// so the harness's own credential for its vendor travels beside it.
const UPSTREAM_AUTHORIZATION = 'x-zwrm-upstream-authorization'
const UPSTREAM_API_KEY = 'x-zwrm-upstream-api-key'
// The platform marks an answer it passed on from the vendor as it came. A
// 401 so marked is the vendor refusing the harness's credential, which is
// the harness's to read: renewing the workspace's identity and sending the
// request again would be wrong twice.
const UPSTREAM_ANSWERED = 'x-zwrm-upstream'

// One identity channel per audience: the CLI never receives the session's
// callback/connector bearer. Each channel coalesces and backs off renewal.
class RenewableIdentity {
  constructor(broker, sessionID) {
    this.broker = broker
    this.sessionID = sessionID
    this.credential = null
    this.renewing = null
    this.retryAt = 0
    this.failures = 0
    // Renewals the control plane refused in a row, stamped on each refusal
    // as err.refusals: callers tell a wake's passing refusal from revocation
    // by how long it lasts (#1664), and a refusal served again from backoff
    // must not count twice.
    this.refused = 0
    this.lastError = null
    this.closed = false
  }

  usable() { return this.credential && this.broker.now() < this.credential.expiresAt }

  async get({ rejected = false, fresh = false } = {}) {
    if (this.closed || this.broker.closed) throw new Error('credential session is no longer active')
    // A 401 is stronger than our local clock; never reuse that bearer.
    if (rejected) this.credential = null
    if (!fresh && !rejected && this.credential && this.broker.now() < this.credential.renewAt) return this.credential.token
    if (!this.renewing && this.broker.now() >= this.retryAt) {
      const pending = this.renew()
      this.renewing = pending
      // Keep error handling in each caller: strict CLI freshness cannot
      // inherit a proxy caller's valid-token fallback through a shared promise.
      void pending.finally(() => { if (this.renewing === pending) this.renewing = null }).catch(() => {})
    }
    try {
      if (this.renewing) return await this.renewing
      throw this.lastError || new Error('identity renewal is backing off')
    } catch (err) {
      if (!this.closed && !fresh && this.usable()) return this.credential.token
      throw err
    }
  }

  async renew() {
    const path = `/agent/identity/${encodeURIComponent(this.broker.machineID)}${this.sessionID ? '/' + encodeURIComponent(this.sessionID) : ''}`
    try {
      const res = await this.broker.fetch(new URL(path, this.broker.metadataURL), { redirect: 'error', signal: AbortSignal.timeout(10_000) })
      if (!res.ok) { const error = new Error(`metadata identity renewal refused (${res.status}): ${(await res.text()).slice(0, 500)}`); error.status = res.status; throw error }
      const next = await res.json()
      const lifetime = (next.expires_at - next.issued_at) * 1000
      if (typeof next.token !== 'string' || !next.token.startsWith('zwai1.') || !Number.isFinite(next.issued_at) || !Number.isFinite(next.expires_at) || lifetime <= EXPIRY_MARGIN_MS || lifetime > 3600_000) throw new Error('metadata returned an invalid identity credential')
      if (this.closed || this.broker.closed) throw new Error('identity changed during renewal')
      // Anchor the CP's signed lifetime to receipt, not the guest's absolute
      // wall clock. A 30s margin also covers metadata transport latency.
      const now = this.broker.now()
      this.credential = { token: next.token, renewAt: now + lifetime / 2, expiresAt: now + lifetime - EXPIRY_MARGIN_MS }
      this.retryAt = 0
      this.failures = 0
      this.refused = 0
      if (this.lastError) this.broker.diagnostic('identity renewal recovered', true)
      this.lastError = null
      return next.token
    } catch (err) {
      if (!this.closed && !this.broker.closed) {
        // Revocation must be immediate even if the old token has time left.
        if ([400, 401, 403, 404, 410].includes(err.status)) {
          this.credential = null
          err.refusals = ++this.refused
        } else {
          this.refused = 0
        }
        if (!this.lastError) this.broker.diagnostic(String(err.message || err), false)
        this.lastError = err
        this.retryAt = this.broker.now() + Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5))
      }
      throw err
    }
  }

  close() { this.closed = true; this.credential = null }
}

export class CredentialBroker {
  // sessionOnly: there is no identity without a session, and no endpoint a
  // CLI could find (#2474). A process on a session host has only its own
  // conversation's. workspaceOnly: there are no sessions and no proxy for them,
  // as in the front of an agent's computer (#2830).
  constructor({ metadataURL, machineID, platformURL, fetchImpl = fetch, now = Date.now, diagnostic = () => {}, sessionOnly = false, workspaceOnly = false }) {
    this.metadataURL = new URL(metadataURL)
    this.platformURL = new URL(platformURL)
    if (!['http:', 'https:'].includes(this.metadataURL.protocol) || !['http:', 'https:'].includes(this.platformURL.protocol)) throw new Error('identity endpoints must be HTTP(S)')
    this.machineID = machineID
    this.fetch = fetchImpl
    this.now = now
    this.diagnostic = diagnostic
    this.sessionOnly = sessionOnly
    this.workspaceOnly = workspaceOnly
    this.sessionID = ''
    this.workspaceIdentity = new RenewableIdentity(this, '')
    this.sessionIdentity = null
    this.routes = new Map()
    this.connectors = new Map()
    this.connectorsRoot = ''
    this.lastCheck = now()
    this.closed = false
  }

  async start(port = 9925) {
    // A stable endpoint lets the CLI and SSH-started harnesses find the broker.
    // Session proxies use a random port and unguessable per-session route.
    this.server = this.sessionOnly ? null : createServer((req, res) => { void this.handle(req, res, false) })
    this.proxy = this.workspaceOnly ? null : createServer((req, res) => { void this.handle(req, res, true) })
    const listen = (server, port) => new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    if (this.server) await listen(this.server, port)
    if (this.proxy) try { await listen(this.proxy, 0) } catch (err) { await this.close(); throw err }
    this.url = this.server ? `http://127.0.0.1:${this.server.address().port}` : ''
    this.proxyURL = this.proxy && `http://127.0.0.1:${this.proxy.address().port}`
    this.timer = setInterval(() => { void this.tick() }, 15_000)
    this.timer.unref()
    // Binding is independent of metadata readiness. The first consumer waits
    // for renewal; a temporary metadata outage cannot prevent daemon startup.
    void this.get().catch(() => {})
    return this
  }

  async tick() {
    const now = this.now()
    const woke = now - this.lastCheck > 45_000 || now < this.lastCheck
    this.lastCheck = now
    if (woke) {
      this.workspaceIdentity.close()
      this.workspaceIdentity = new RenewableIdentity(this, '')
      this.sessionIdentity?.close()
      this.sessionIdentity = this.sessionID ? new RenewableIdentity(this, this.sessionID) : null
    }
    try { await this.get() } catch { /* renewal emits transition diagnostics */ }
  }

  async get(sessionID = this.sessionID, rejected = false) {
    if (sessionID === '') {
      if (this.sessionOnly) throw new Error('there is no identity without a session here')
      return this.workspaceIdentity.get({ rejected })
    }
    if (sessionID !== this.sessionID || !this.sessionIdentity) throw new Error('credential session is no longer active')
    return this.sessionIdentity.get({ rejected })
  }

  // No bearer or mutable header object crosses the harness boundary.
  async activate(spec) {
    this.sessionIdentity?.close()
    this.sessionID = spec.session_id
    this.sessionIdentity = new RenewableIdentity(this, this.sessionID)
    this.routes.clear()
    this.connectors.clear()
    this.connectorsRoot = ''
    await this.get()
    const root = '/' + randomUUID()
    const servers = {}
    const connectors = new Map()
    for (const [name, cfg] of Object.entries(spec.mcp_servers || {})) {
      const target = new URL(cfg.url)
      if (target.origin !== this.platformURL.origin || target.username || target.password) throw new Error('connector URL is outside the platform')
      const route = `${root}/mcp/${encodeURIComponent(name)}`
      this.routes.set(route, { url: target, sessionID: this.sessionID })
      servers[name] = { ...cfg, url: this.proxyURL + route }
      delete servers[name].headers
      if (GATEWAY_SERVER.test(target.pathname) && !target.search) connectors.set(name, target)
    }
    const gateway = `${root}/gateway`
    this.routes.set(gateway + '/chat/completions', { url: new URL('/v1/openai/chat/completions', this.platformURL), sessionID: this.sessionID })
    // Scripts the session runs call its connectors through the gateway's
    // REST face (`zwrm connectors call`), as the session: the same identity,
    // sign-ins, tool rules and audit as the harness's own calls. The address
    // goes into the session's environment: the harness and what it runs, and
    // the chat's shell commands, inherit it; a terminal or SSH login has
    // none. It stops working when the session ends. Its root is its own, so
    // whoever reads it learns nothing of the session's other routes.
    this.connectors = connectors
    this.connectorsRoot = `/${randomUUID()}/connectors`
    const env = { ...spec.env, ZWRM_GATEWAY_TOKEN: 'broker', ZWRM_CONNECTORS_URL: this.proxyURL + this.connectorsRoot }
    return { ...spec, mcp_servers: servers, gateway_url: this.proxyURL + gateway, env }
  }

  // The route under ZWRM_CONNECTORS_URL a script asked for: the list of the
  // session's connectors (GET /), a connector's OpenAPI description
  // (GET /{name}/openapi.json) or one of its tools (POST /{name}/tools/{tool},
  // ?envelope=full for the raw MCP result).
  // Anything else is null.
  connectorRoute(rest, method) {
    if (rest === '' || rest === '/') return method === 'GET' ? { list: true } : null
    const parts = rest.split('/')
    if (parts[0] !== '') return null
    let name, tool
    try {
      name = decodeURIComponent(parts[1])
      tool = parts.length === 4 ? decodeURIComponent(parts[3]) : ''
    } catch { return null }
    const target = this.connectors.get(name)
    if (!target) return null
    if (parts.length === 3 && parts[2] === 'openapi.json' && method === 'GET') {
      return { url: new URL(target.pathname + '/openapi.json', target), sessionID: this.sessionID }
    }
    if (parts.length === 4 && parts[2] === 'tools' && tool && method === 'POST') {
      return { url: new URL(target.pathname + '/tools/' + encodeURIComponent(tool), target), sessionID: this.sessionID, tool: true }
    }
    return null
  }

  deactivate(sessionID) {
    if (this.sessionID !== sessionID) return
    this.sessionIdentity?.close()
    this.sessionIdentity = null
    this.sessionID = ''
    this.routes.clear()
    this.connectors.clear()
    this.connectorsRoot = ''
    void this.get().catch(() => {})
  }

  async request(url, init = {}, sessionID = this.sessionID) {
    const target = new URL(url)
    if (target.origin !== this.platformURL.origin || target.username || target.password) throw new Error('credential destination is outside the platform')
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.get(sessionID, attempt > 0)
      const headers = new Headers(init.headers)
      headers.set('authorization', `Bearer ${token}`)
      const res = await this.fetch(target, { ...init, headers, redirect: 'manual' })
      if (res.status !== 401 || attempt === 1 || res.headers.has(UPSTREAM_ANSWERED)) return res
      await res.body?.cancel()
    }
  }

  async handle(req, res, sessionProxy) {
    try {
      // Reject browser-origin requests and DNS rebinding to the local broker.
      const expected = sessionProxy ? this.proxyURL : this.url
      if (req.headers.origin || req.headers.host !== new URL(expected).host) { res.writeHead(403).end(); return }
      const path = new URL(req.url, expected)
      if (!sessionProxy && path.pathname === '/token' && req.method === 'GET') {
        // A fresh workspace-only identity per CLI invocation also handles
        // restores on hosts whose guest clock has not caught up. Do not
        // return a cached token if metadata cannot establish freshness.
        const token = await this.workspaceIdentity.get({ fresh: true })
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ token }))
        return
      }
      let route = sessionProxy ? this.routes.get(path.pathname) : null
      const root = this.connectorsRoot
      if (sessionProxy && !route && root && (path.pathname === root || path.pathname.startsWith(root + '/'))) {
        route = this.connectorRoute(path.pathname.slice(root.length), req.method)
        // A tool's raw MCP result instead of the flattened one: the only
        // query a connector route takes.
        if (route?.tool && path.search === '?envelope=full') route = { ...route, url: new URL(route.url.pathname + path.search, route.url), query: true }
        if (route?.list && !path.search) {
          req.resume()
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ connectors: [...this.connectors.keys()].sort() }))
          return
        }
        if (route?.list) route = null
      }
      if (!sessionProxy && path.pathname === '/gateway/chat/completions') route = { url: new URL('/v1/openai/chat/completions', this.platformURL), sessionID: '' }
      // A vendor route works for the workspace, not for one session: a
      // harness in a terminal has no session, and nothing is booked to one.
      const vendor = !sessionProxy && req.method === 'POST' && VENDOR_ROUTES.has(path.pathname)
      if (vendor) route = { url: new URL(VENDOR_ROUTES.get(path.pathname) + path.search, this.platformURL), sessionID: '' }
      if (!route || !['GET', 'POST', 'DELETE'].includes(req.method)) { res.writeHead(404).end(); return }
      // A vendor's API takes parameters in the query (?beta=true); nothing
      // else here does.
      if (path.search && !vendor && !route.query) { res.writeHead(400).end(); return }
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (vendor && (key === UPSTREAM_AUTHORIZATION || key === UPSTREAM_API_KEY)) continue
        if (!HOP_HEADERS.includes(key) && key !== 'content-length' && value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
      }
      if (vendor) {
        if (req.headers.authorization) headers.set(UPSTREAM_AUTHORIZATION, req.headers.authorization)
        if (req.headers['x-api-key']) headers.set(UPSTREAM_API_KEY, req.headers['x-api-key'])
        // The harness has no credential for its vendor: answered here, in
        // the vendor's own shape, without spending the workspace's identity
        // on a request that can only be refused.
        if (!headers.has(UPSTREAM_AUTHORIZATION) && !headers.has(UPSTREAM_API_KEY)) {
          req.resume()
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'The request carries no credential for the model provider.' } }))
          return
        }
      }
      const chunks = []
      let length = 0
      for await (const chunk of req) { length += chunk.length; if (length > MAX_REQUEST) { res.writeHead(413).end(); return }; chunks.push(chunk) }
      const controller = new AbortController()
      res.once('close', () => { if (!res.writableEnded) controller.abort() })
      const upstream = await this.request(route.url, { method: req.method, headers, ...(req.method === 'GET' ? {} : { body: Buffer.concat(chunks) }), signal: controller.signal }, route.sessionID)
      // Redirects must never send a harness or bearer to an untrusted origin.
      if (upstream.status >= 300 && upstream.status < 400) { await upstream.body?.cancel(); throw new Error('platform proxy refused a redirect') }
      const responseHeaders = {}
      upstream.headers.forEach((value, key) => { if (!HOP_HEADERS.includes(key) && !['content-encoding', 'content-length', 'set-cookie', UPSTREAM_ANSWERED].includes(key)) responseHeaders[key] = value })
      res.writeHead(upstream.status, responseHeaders)
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res)
      else res.end()
    } catch (err) {
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(err.message || err) })) }
      else res.destroy()
    }
  }

  async close() {
    this.closed = true
    clearInterval(this.timer)
    this.workspaceIdentity.close()
    this.sessionIdentity?.close()
    await Promise.all([this.server, this.proxy].filter(Boolean).map(s => new Promise(resolve => { s.closeAllConnections(); s.close(resolve) })))
  }
}
