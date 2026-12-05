// The session host (#2474): the one process that runs as root in a VM the
// platform owns, where conversations of agents without a computer run. It
// starts, limits and ends one daemon process per live conversation
// (server.mjs with a `hosted` config) and carries everything to and from it:
//
//   control plane ── HTTP, host token ──▶ /s/<session>/…  ──▶ its process
//   its process ── Unix socket ──▶ /platform/…  ──▶ the platform
//                              └─▶ /identity    ──▶ the metadata service,
//                                                   for its own session only
//
// Conversations of different organizations share a VM here, so a process is
// shut in by the kernel rather than by what it agrees to do: a user of its
// own, no capabilities, its own network namespace holding nothing but a
// loopback device, a root file system with only node and the daemon in it,
// and a cgroup that caps its memory, processes and CPU (session-host-launch).
// Only this process can ask for identities, and it hands each process its own
// conversation's.
//
// Nothing a process sends may harm this one or another conversation, since
// what runs in it could have been taken over: no connection to the platform is
// shared between conversations, a request goes on only with exactly the body
// it declared, its directory is a file system that is unmounted rather than
// cleaned up by root, and connections, log lines and identities are counted.
//
// A few processes are kept ready. They belong to nobody until a conversation
// takes one, and a process serves one conversation and then ends.

import { createServer, request as httpRequest, Agent as HTTPAgent } from 'node:http'
import { request as httpsRequest, Agent as HTTPSAgent } from 'node:https'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { pathToFileURL } from 'node:url'
import { pipeline } from 'node:stream'
import { promisify } from 'node:util'

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const DEFAULT_PORT = 9924
const FIRST_UID = 20_000
const START_TIMEOUT_MS = 20_000
const CGROUP_ROOT = '/sys/fs/cgroup'
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'expect', 'content-length'])
// Where a request came from is this host's to say, not a process's.
const FROM_HEADERS = /^(x-forwarded-.*|x-real-ip|forwarded)$/
// What one conversation is planned at, and what the host itself keeps. A
// process may use more for a while, up to its own limit.
export const PLANNED_MB = 76
const HOST_MB = 700
// Below this much free memory the host takes no new conversation, whatever
// its count says.
const MIN_FREE_MB = 350
// Below this much the conversation using the most memory ends, before the
// kernel picks one that did nothing.
const GUARD_FREE_MB = 220
// How long it gets to be gone before the next one ends.
const GUARD_WAIT_MS = 2000
// How many processes wait for a conversation, so that a new one needn't wait
// for its start. Until they have one they get a fifth of the CPU that a process
// with a conversation gets, their start included.
const SPARE = 5
const SPARE_WEIGHT = 20
// A process's connections to the platform and to its identity.
const MAX_CONNECTIONS = 32
// The log lines a process may write at once and per second, and their length.
const LOG_BURST = 200
const LOG_PER_SECOND = 10
const LOG_LINE = 1000
// No conversation keeps its process longer than this, counted from when it
// took it: one that is in use stays with its process, and one that was taken
// over would stay forever. A spare waits as long as it has to.
const MAX_LIFETIME_MS = 12 * 3600_000
// How long a process that refused its session may take to pass on why.
const REFUSAL_RELAY_MS = 10_000

const run = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...args) => console.log(new Date().toISOString(), ...args)

function send(res, status, obj) {
  if (res.headersSent) return res.destroy()
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

const passHeaders = (headers) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP_HEADERS.has(k) && !FROM_HEADERS.test(k)))

// bodyLength is how much body a request says it has, or -1 when it doesn't
// say: a body goes on only at a declared length, so what follows it on a
// connection is never read as something else.
function bodyLength(req) {
  if (req.headers['transfer-encoding'] !== undefined) return -1
  const length = req.headers['content-length']
  if (length === undefined) return 0
  return /^\d{1,12}$/.test(length) ? Number(length) : -1
}

// relay passes an answer on. What can't be one is a 502 here, and so is a
// redirect: the daemon never sends one, and whoever followed it with this
// host's token could be led to another conversation.
function relay(from, res) {
  try {
    if (from.statusCode < 200 || from.statusCode > 599 || (from.statusCode >= 300 && from.statusCode <= 399)) throw new Error(`status ${from.statusCode}`)
    const length = from.headers['content-length']
    res.writeHead(from.statusCode, { ...passHeaders(from.headers), ...(length === undefined ? {} : { 'content-length': length }) })
    res.flushHeaders()
  } catch (err) {
    from.destroy()
    send(res, 502, { error: `an answer that can't be passed on: ${err.message}` })
    return false
  }
  pipeline(from, res, () => {})
  return true
}

// LineLog writes a process's output to this host's log, a line at a time and
// only so much of it. Over its budget the rest is dropped and the process
// waits for its own output.
class LineLog {
  constructor(prefix, now = Date.now) {
    this.prefix = prefix
    this.now = now
    this.left = LOG_BURST
    this.at = now()
    this.dropped = 0
  }

  attach(stream) {
    let rest = ''
    stream.setEncoding('utf8').on('data', (text) => {
      const lines = (rest + text).split('\n')
      rest = lines.pop().slice(0, LOG_LINE)
      for (const line of lines) if (line && !this.write(line)) this.dropped++
      if (this.dropped > 0 && this.left < 1) {
        stream.pause()
        setTimeout(() => stream.resume(), 1000).unref()
      }
    })
    stream.on('error', () => {})
    stream.on('end', () => { if (rest) this.write(rest) })
  }

  write(line) {
    const now = this.now()
    this.left = Math.min(LOG_BURST, this.left + (now - this.at) * LOG_PER_SECOND / 1000)
    this.at = now
    if (this.left < 1) return false
    this.left--
    if (this.dropped > 0) {
      console.log(`${this.prefix()} (${this.dropped} lines left out)`)
      this.dropped = 0
    }
    console.log(`${this.prefix()} ${line.slice(0, LOG_LINE)}`)
    return true
  }
}

function meminfoMB(key) {
  try {
    return Math.floor(Number(readFileSync('/proc/meminfo', 'utf8').match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'))[1]) / 1024)
  } catch {
    return 0
  }
}

export class SessionHost {
  // config: what the control plane answers (loadConfig). jail: how a process
  // is started and cleaned up after (confined, unconfined).
  constructor(config, { dir = '/run/zwrm-sessions', jail, freeMB = () => meminfoMB('MemAvailable'), totalMB = meminfoMB('MemTotal'), startsAtOnce = availableParallelism(), now = Date.now } = {}) {
    this.config = config
    this.dir = dir
    this.jail = jail
    this.freeMB = freeMB
    // The clock a conversation's time on its process is measured by.
    this.now = now
    this.max = config.max_sessions > 0 ? config.max_sessions : Math.max(1, Math.floor((totalMB - HOST_MB) / PLANNED_MB))
    this.spare = config.spare ?? SPARE
    this.tokenDigest = createHash('sha256').update(config.token).digest()
    this.platform = new URL(config.platform_url)
    this.metadata = new URL(config.metadata_url)
    this.nextSlot = 0
    this.sessions = new Map() // session id -> slot
    this.slots = new Set()
    this.draining = false
    this.startFailures = 0
    // A start is all computing: more at once than there are CPUs would only
    // all be ready as late as the last. The others wait in line.
    this.startsAtOnce = startsAtOnce
    this.starting = 0
    this.line = []
  }

  // ---- processes ------------------------------------------------------------

  startSlot(jail = this.jail) {
    const n = this.nextSlot++
    // A user id is used once while the host runs, so nothing a process left
    // behind could ever belong to a later one.
    const slot = { n, jail, uid: FIRST_UID + n, dir: `${this.dir}/${n}`, token: randomBytes(24).toString('hex'), session: '', exited: false, killed: false, takenAt: 0, requests: 0, identities: 10, identitiesAt: Date.now() }
    slot.socket = `${slot.dir}/agentd.sock`
    slot.upstream = `${slot.dir}/up.sock`
    // Its own connections to the platform: what goes wrong on one is its own
    // conversation's alone.
    slot.agent = new (this.platform.protocol === 'https:' ? HTTPSAgent : HTTPAgent)({ keepAlive: true, maxSockets: MAX_CONNECTIONS })
    slot.gone = new Promise((resolve) => { slot.resolveGone = resolve })
    this.slots.add(slot)
    slot.ready = this.boot(slot).catch((err) => {
      this.kill(slot, `it did not start: ${err.message}`)
      if (!slot.child) void this.finish(slot, err.message)
      throw err
    })
    slot.ready.catch(() => {})
    return slot
  }

  async boot(slot) {
    if (this.starting < this.startsAtOnce) this.starting++
    else await new Promise((resolve) => this.line.push(resolve))
    try {
      await this.launch(slot)
    } finally {
      const next = this.line.shift()
      if (next) next()
      else this.starting--
    }
  }

  async launch(slot) {
    if (slot.killed) throw new Error('ended before it started')
    await slot.jail.prepare(slot)
    mkdirSync(`${slot.dir}/home`, { mode: 0o700 })
    writeFileSync(`${slot.dir}/config.json`, JSON.stringify({
      token: slot.token,
      platform_url: this.config.platform_url,
      metadata_url: this.config.metadata_url,
      machine_id: this.config.machine_id,
      hosted: {
        socket: slot.socket,
        upstream_socket: slot.upstream,
        idle_seconds: this.config.idle_seconds,
        wait_seconds: this.config.wait_seconds,
      },
    }), { mode: 0o400 })
    slot.server = createServer({ headersTimeout: 10_000, requestTimeout: 60_000 }, (req, res) => this.upstream(slot, req, res))
    slot.server.maxConnections = MAX_CONNECTIONS
    await new Promise((resolve, reject) => {
      slot.server.once('error', reject)
      slot.server.listen(slot.upstream, resolve)
    })
    slot.server.on('error', (err) => log(`slot ${slot.n}: upstream socket failed: ${err.message}`))
    if (process.getuid() === 0) {
      for (const p of [`${slot.dir}/home`, `${slot.dir}/config.json`, slot.upstream]) chownSync(p, slot.uid, slot.uid)
    }
    chmodSync(slot.upstream, 0o600)
    if (slot.killed) throw new Error('ended before it started')
    const child = slot.jail.start(slot)
    child.on('error', (err) => {
      // Without a process there is no exit to wait for.
      if (child.pid === undefined) void this.finish(slot, err.message)
      else log(`slot ${slot.n}: ${err.message}`)
    })
    child.on('exit', (code, signal) => void this.finish(slot, signal || `exit ${code}`))
    slot.child = child
    const lines = new LineLog(() => `[${slot.n}${slot.session ? ' ' + slot.session : ''}]`)
    for (const stream of [child.stdout, child.stderr]) if (stream) lines.attach(stream)
    const deadline = Date.now() + START_TIMEOUT_MS
    for (;;) {
      if (slot.exited) throw new Error('the process ended while starting')
      if (existsSync(slot.socket) && await this.ping(slot)) break
      if (Date.now() > deadline) throw new Error('the process did not start in time')
      await sleep(25)
    }
    this.startFailures = 0
  }

  ping(slot) {
    return new Promise((resolve) => {
      const req = httpRequest({ socketPath: slot.socket, path: '/healthz', headers: { authorization: `Bearer ${slot.token}` }, timeout: 2000 }, (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      })
      req.on('error', () => resolve(false))
      req.on('timeout', () => req.destroy())
      req.end()
    })
  }

  // finish is the end of a process, once: its conversation is free to start
  // again at once, its place only when nothing of it is left.
  async finish(slot, how) {
    if (slot.exited) return
    slot.exited = true
    if (slot.jail.ranOutOfMemory(slot)) how = 'out of memory'
    // Why this host ended it, when it did.
    if (slot.endedFor && how !== 'out of memory') how = `${how}: ${slot.endedFor}`
    slot.how = how
    if (slot.session) {
      if (this.sessions.get(slot.session) === slot) this.sessions.delete(slot.session)
      log(`session ${slot.session}: its process ended (${how})`)
    } else if (!slot.killed) {
      log(`slot ${slot.n}: a spare process ended (${how})`)
    }
    if (!slot.session && !this.draining) this.startFailures++
    slot.server?.close()
    slot.server?.closeAllConnections()
    slot.agent.destroy()
    try {
      await slot.jail.clean(slot)
    } catch (err) {
      log(`slot ${slot.n}: could not be cleaned up: ${err.message}`)
    }
    this.slots.delete(slot)
    slot.resolveGone()
    this.topUp()
  }

  // kill ends a process; why is said where its end is logged, and to whoever
  // was talking to it.
  kill(slot, why) {
    slot.killed = true
    slot.endedFor ||= why
    slot.child?.kill('SIGKILL')
  }

  // topUp keeps the spare processes there. When they keep failing to start it
  // tries more slowly instead of spinning.
  topUp() {
    if (this.draining || this.toppingUp) return
    const missing = () => this.spare - [...this.slots].filter((s) => !s.session && !s.exited).length
    if (missing() <= 0 || this.slots.size >= this.max + this.spare || this.freeMB() < MIN_FREE_MB) return
    this.toppingUp = true
    const delay = this.startFailures > 0 ? Math.min(30_000, 500 * 2 ** this.startFailures) : 0
    setTimeout(async () => {
      try {
        if (!this.draining && missing() > 0) await this.startSlot().ready
      } catch (err) {
        log(`a spare process did not start: ${err.message}`)
      } finally {
        this.toppingUp = false
        this.topUp()
      }
    }, delay)
  }

  // guard ends the conversation that uses the most memory when the VM is
  // about to run out of it, and any that has run for far too long.
  guard(now = this.now()) {
    for (const slot of this.slots) {
      // One with no time taken was given its conversation some other way:
      // never ended for it.
      if (!slot.exited && slot.session && slot.takenAt && now - slot.takenAt > MAX_LIFETIME_MS) this.kill(slot, `it had its conversation for ${MAX_LIFETIME_MS / 3600_000} hours`)
    }
    if (this.freeMB() >= GUARD_FREE_MB) return
    // The one ended last gives its memory back first; another would end for
    // nothing.
    if (this.slots.has(this.guarded) && now - this.guardedAt < GUARD_WAIT_MS) return
    let most = null
    let mostBytes = 0
    for (const slot of this.slots) {
      if (slot.exited || slot.killed) continue
      const bytes = slot.jail.memory(slot)
      if (bytes > mostBytes) [most, mostBytes] = [slot, bytes]
    }
    if (!most) return
    log(`memory is short: ending ${most.session ? `session ${most.session}` : 'a spare process'}, which uses ${mostBytes >> 20} MB`)
    this.guarded = most
    this.guardedAt = now
    this.kill(most, `memory was short (it used ${mostBytes >> 20} MB)`)
  }

  // ---- what a process may reach ---------------------------------------------

  upstream(slot, req, res) {
    if (slot.requests >= MAX_CONNECTIONS) return send(res, 429, { error: 'too many requests at once' })
    slot.requests++
    res.once('close', () => { slot.requests-- })
    if (req.url === '/identity' && req.method === 'GET') return this.identity(slot, res)
    if (!req.url.startsWith('/platform/')) return send(res, 404, { error: 'no such route' })
    if (!['GET', 'POST', 'DELETE'].includes(req.method)) return send(res, 405, { error: 'method not allowed' })
    const length = bodyLength(req)
    if (length < 0) return send(res, 411, { error: 'a body needs its length' })
    const https = this.platform.protocol === 'https:'
    // The path goes out as it came and the host is always the platform's: no
    // URL is resolved from what a process sends.
    this.pass(req, res, length, (https ? httpsRequest : httpRequest)({
      hostname: this.platform.hostname,
      port: this.platform.port || (https ? 443 : 80),
      path: req.url.slice('/platform'.length),
      method: req.method,
      headers: { ...passHeaders(req.headers), host: this.platform.host, 'content-length': String(length) },
      agent: slot.agent,
    }), { gone: 502, why: 'the platform did not answer' })
  }

  // pass sends a request on with exactly the body it declared, and its answer
  // back once all of it is sent: an answer may come before that, and ending
  // there would cut the request off and look like nothing answered.
  pass(req, res, length, out, { gone, why, onStatus = () => {} }) {
    let refused = 0
    out.on('response', (from) => {
      onStatus(from.statusCode)
      if (out.writableFinished) return relay(from, res)
      if (from.statusCode >= 400 && from.statusCode <= 599) refused = from.statusCode
      out.once('finish', () => relay(from, res))
    })
    out.on('error', (err) => {
      if (refused) return send(res, refused, { error: 'refused before it was all read' })
      onStatus(0)
      send(res, gone, { error: `${typeof why === 'function' ? why() : why}: ${err.message}` })
    })
    res.on('close', () => { if (!res.writableFinished) out.destroy() })
    if (length === 0) {
      req.resume()
      out.end()
    } else pipeline(req, out, () => {})
  }

  identity(slot, res) {
    if (!slot.session) return send(res, 403, { error: 'this process has no session' })
    const now = Date.now()
    slot.identities = Math.min(10, slot.identities + (now - slot.identitiesAt) / 5000)
    slot.identitiesAt = now
    if (slot.identities < 1) return send(res, 429, { error: 'asked too often' })
    slot.identities--
    const path = `/agent/identity/${encodeURIComponent(this.config.machine_id)}/${encodeURIComponent(slot.session)}`
    const req = httpRequest({ hostname: this.metadata.hostname, port: this.metadata.port || 80, path, timeout: 10_000, agent: false }, (from) => relay(from, res))
    req.on('error', (err) => send(res, 503, { error: `the metadata service did not answer: ${err.message}` }))
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.end()
  }

  // ---- what the control plane may do ----------------------------------------

  authorized(req) {
    const header = req.headers.authorization || ''
    if (!header.startsWith('Bearer ')) return false
    return timingSafeEqual(createHash('sha256').update(header.slice(7).trim()).digest(), this.tokenDigest)
  }

  status() {
    return {
      ok: true,
      version: VERSION,
      draining: this.draining,
      max: this.max,
      live: this.sessions.size,
      spare: [...this.slots].filter((s) => !s.session && !s.exited).length,
      free_mb: this.freeMB(),
      sessions: [...this.sessions.keys()],
    }
  }

  refusal() {
    if (this.draining) return 'this session host is being replaced'
    if (this.sessions.size >= this.max || this.freeMB() < MIN_FREE_MB) return 'this session host is full'
    return ''
  }

  async handle(req, res) {
    try {
      if (!this.authorized(req)) return send(res, 401, { error: 'unauthorized' })
      const url = new URL(req.url, 'http://host')
      if (url.pathname === '/healthz' && req.method === 'GET') return send(res, 200, this.status())
      if (url.pathname === '/drain' && req.method === 'POST') {
        this.drain()
        return send(res, 200, this.status())
      }
      const m = url.pathname.match(/^\/s\/([A-Za-z0-9_-]{1,128})(\/.*)?$/)
      if (!m) return send(res, 404, { error: 'no such route' })
      await this.session(m[1], (m[2] || '/') + url.search, req, res)
    } catch (err) {
      log('request failed:', err?.stack || err)
      send(res, 500, { error: 'internal error' })
    }
  }

  async session(id, path, req, res) {
    const slot = this.sessions.get(id)
    if (path === '/' && req.method === 'DELETE') {
      if (!slot) return send(res, 200, { ended: false })
      this.kill(slot, 'the control plane ended it')
      // Answered once nothing of it runs any more.
      await slot.gone
      return send(res, 200, { ended: true })
    }
    if (slot) {
      // Still starting: whoever asks waits for it, and is never told that
      // there is none and another may be started.
      try { await slot.ready } catch (err) { return this.notStarted(req, res, err) }
      return this.proxy(slot, path, req, res)
    }
    if (path === '/healthz' && req.method === 'GET') {
      const why = this.refusal()
      if (why) return send(res, 503, { error: why })
      return send(res, 200, { ok: true, version: VERSION, active_session: null, state: null })
    }
    if (path === '/v1/sessions' && req.method === 'POST') return this.create(id, path, req, res)
    // 410 and not 404: the conversation exists, its process doesn't.
    req.resume()
    send(res, 410, { error: 'no process runs for this session' })
  }

  async create(id, path, req, res) {
    const why = this.refusal()
    if (why) {
      req.resume()
      return send(res, 503, { error: why })
    }
    const slot = [...this.slots].find((s) => !s.session && !s.exited && !s.killed) || this.startSlot()
    // Taken before anything is awaited: a second create for the same session
    // finds it and is answered by the process.
    slot.session = id
    slot.takenAt = this.now()
    slot.jail.taken(slot)
    this.sessions.set(id, slot)
    this.topUp()
    try {
      await slot.ready
    } catch (err) {
      if (this.sessions.get(id) === slot) this.sessions.delete(id)
      return this.notStarted(req, res, err)
    }
    this.proxy(slot, path, req, res, (status) => {
      if (status >= 200 && status <= 299) return
      // A process whose session didn't start serves no other: from now on a
      // new create for the session gets another one. It ends once its own
      // answer, which says why, has been passed on, or a little later.
      if (this.sessions.get(id) === slot) this.sessions.delete(id)
      const why = status ? `its session did not start (${status})` : 'its session did not start'
      const end = () => this.kill(slot, why)
      if (res.writableEnded || res.destroyed) return end()
      res.once('close', end)
      setTimeout(end, REFUSAL_RELAY_MS).unref()
    })
  }

  notStarted(req, res, err) {
    req.resume()
    send(res, 503, { error: `no process could be started: ${err.message}` })
  }

  proxy(slot, path, req, res, onStatus) {
    const length = bodyLength(req)
    if (length < 0) return send(res, 411, { error: 'a body needs its length' })
    this.pass(req, res, length, httpRequest({
      socketPath: slot.socket,
      path,
      method: req.method,
      // keep-alive: otherwise the process closes the connection as soon as it
      // has answered, the request read or not.
      headers: { ...passHeaders(req.headers), host: 'agentd', authorization: `Bearer ${slot.token}`, 'content-length': String(length), connection: 'keep-alive' },
      agent: false,
      // 410: it ended between our look and the request.
    }), { gone: 410, why: () => (slot.endedFor ? `the session's process is gone (${slot.endedFor})` : "the session's process is gone"), onStatus })
  }

  // drain takes no new conversation; the ones here end by themselves once
  // idle, and the control plane starts them elsewhere.
  drain() {
    if (this.draining) return
    this.draining = true
    log('draining')
    for (const slot of this.slots) if (!slot.session) this.kill(slot, 'the host is draining')
  }

  listen(port = this.config.port || DEFAULT_PORT, address = '0.0.0.0') {
    this.server = createServer((req, res) => void this.handle(req, res))
    this.server.requestTimeout = 120_000
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, address, () => {
        this.topUp()
        // Memory frees up and failed starts recover without an event here.
        setInterval(() => this.topUp(), 5000).unref()
        setInterval(() => this.guard(), 500).unref()
        resolve(this.server.address().port)
      })
    })
  }

  async close() {
    this.draining = true
    const running = [...this.slots]
    for (const slot of running) this.kill(slot, 'the host is stopping')
    this.server?.closeAllConnections()
    await new Promise((r) => (this.server ? this.server.close(r) : r()))
    await Promise.all(running.map((slot) => slot.gone))
  }
}

// ---- starting a process -------------------------------------------------------

// V8 flags and an allocator setting that keep an idle process at about 50 MB;
// the work here is waiting for the network.
const NODE_FLAGS = ['--max-semi-space-size=1', '--optimize-for-size', '--v8-pool-size=1']

function processEnv(slot) {
  return {
    PATH: '/usr/local/bin',
    HOME: `${slot.dir}/home`,
    ZWRM_AGENTD_CONFIG: `${slot.dir}/config.json`,
    ZWRM_AGENTD_HARNESSES: 'pi',
    MALLOC_ARENA_MAX: '1',
    UV_THREADPOOL_SIZE: '2',
  }
}

// confined shuts a process in. Its directory is a small file system of its
// own, its cgroup caps what it uses, and everything else is set up by the
// launcher before it gives up root (session-host-launch); a step that fails
// starts nothing.
export function confined(config) {
  const memoryMB = config.memory_mb > 0 ? config.memory_mb : 320
  const cgroup = (slot) => `${CGROUP_ROOT}/zwrm/${slot.n}`
  const read = (file) => {
    try { return readFileSync(file, 'utf8') } catch { return '' }
  }
  return {
    async prepare(slot) {
      mkdirSync(slot.dir, { mode: 0o700 })
      await run('mount', ['-t', 'tmpfs', '-o', `size=8m,nr_inodes=512,mode=0700,uid=${slot.uid},gid=${slot.uid},nosuid,nodev,noexec`, 'tmpfs', slot.dir])
      slot.mounted = true
      const dir = cgroup(slot)
      mkdirSync(dir)
      writeFileSync(`${dir}/memory.max`, String(memoryMB * 1024 * 1024))
      writeFileSync(`${dir}/memory.oom.group`, '1')
      // Only there when the kernel has swap at all.
      if (existsSync(`${dir}/memory.swap.max`)) writeFileSync(`${dir}/memory.swap.max`, '0')
      writeFileSync(`${dir}/pids.max`, '32')
      writeFileSync(`${dir}/cpu.max`, '100000 100000')
      if (!slot.session) writeFileSync(`${dir}/cpu.weight`, String(SPARE_WEIGHT))
    },
    // taken: a conversation has it now. One that isn't prepared yet will be as
    // such.
    taken(slot) {
      if (existsSync(cgroup(slot))) writeFileSync(`${cgroup(slot)}/cpu.weight`, '100')
    },
    // args: what node runs, the daemon unless a test tries something else.
    start(slot, args = [...NODE_FLAGS, `--max-old-space-size=${Math.floor(memoryMB * 0.75)}`, '/opt/zwrm-agentd/server.mjs']) {
      return spawn('/usr/local/bin/session-host-launch', [String(slot.uid), cgroup(slot), slot.dir, process.execPath, ...args], {
        env: { ...processEnv(slot), PATH: process.env.PATH },
        cwd: '/',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    },
    memory: (slot) => Number(read(`${cgroup(slot)}/memory.current`)),
    ranOutOfMemory: (slot) => Number(read(`${cgroup(slot)}/memory.events`).match(/^oom_kill (\d+)/m)?.[1]) > 0,
    // clean ends whatever the process left running and only then lets its
    // directory and cgroup go. Nothing of either is walked as root: the
    // directory is unmounted whole.
    async clean(slot) {
      const dir = cgroup(slot)
      for (let wait = 5; existsSync(dir); wait = Math.min(500, wait * 2)) {
        for (const pid of read(`${dir}/cgroup.procs`).split('\n').filter(Boolean)) {
          try { process.kill(Number(pid), 'SIGKILL') } catch {}
        }
        try {
          rmdirSync(dir)
        } catch (err) {
          if (err.code !== 'EBUSY') throw err
          await sleep(wait)
        }
      }
      if (slot.mounted) await run('umount', ['-l', slot.dir])
      if (existsSync(slot.dir)) rmdirSync(slot.dir)
    },
  }
}

// unconfined runs the same process as this user, for tests and for trying the
// host on a developer's machine. The image never uses it.
export function unconfined() {
  return {
    async prepare(slot) { mkdirSync(slot.dir, { mode: 0o700 }) },
    taken() {},
    start: (slot) => spawn(process.execPath, [...NODE_FLAGS, new URL('./server.mjs', import.meta.url).pathname], {
      env: { ...processEnv(slot), PATH: process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
    memory: () => 0,
    ranOutOfMemory: () => false,
    clean: (slot) => rm(slot.dir, { recursive: true, force: true }),
  }
}

// prepareDirectories makes what the processes' file systems hang off.
export function prepareDirectories(dir) {
  for (const [path, mode] of [[dir, 0o711], ['/run/zwrm-root', 0o700]]) {
    mkdirSync(path, { recursive: true })
    chmodSync(path, mode)
  }
}

// prepareVM sets up what the processes' limits and confinement rest on, for
// the whole VM. The host doesn't start without any of it.
function prepareVM() {
  // A VM's init mounts /sys without the cgroup tree.
  if (!existsSync(`${CGROUP_ROOT}/cgroup.controllers`)) execFileSync('mount', ['-t', 'cgroup2', 'none', CGROUP_ROOT])
  const controllers = readFileSync(`${CGROUP_ROOT}/cgroup.controllers`, 'utf8').trim().split(' ')
  for (const c of ['memory', 'pids', 'cpu']) if (!controllers.includes(c)) throw new Error(`the kernel has no ${c} cgroup controller`)
  writeFileSync(`${CGROUP_ROOT}/cgroup.subtree_control`, '+memory +pids +cpu')
  mkdirSync(`${CGROUP_ROOT}/zwrm`, { recursive: true })
  writeFileSync(`${CGROUP_ROOT}/zwrm/cgroup.subtree_control`, '+memory +pids +cpu')
  // All of them together leave the host and the kernel room, should guard()
  // come too late.
  writeFileSync(`${CGROUP_ROOT}/zwrm/memory.max`, String((meminfoMB('MemTotal') - 300) * 1024 * 1024))
  writeFileSync('/proc/self/oom_score_adj', '-1000')
  // Every process's connections end here.
  execFileSync('prlimit', ['--pid', String(process.pid), '--nofile=65536:65536'])
  // Nothing here needs user namespaces or BPF, which would open much more of
  // the kernel to a process than it has otherwise.
  for (const [key, value] of [['user/max_user_namespaces', '0'], ['kernel/unprivileged_bpf_disabled', '1'], ['kernel/dmesg_restrict', '1'], ['kernel/kptr_restrict', '2']]) {
    writeFileSync(`/proc/sys/${key}`, value)
    const now = readFileSync(`/proc/sys/${key}`, 'utf8').trim()
    if (now !== value) throw new Error(`${key} is ${now}, not ${value}`)
  }
}

// bootedAs is what a VM is told on its kernel command line: its machine and
// where its metadata service is, its own gateway unless another is named.
export function bootedAs(cmdline) {
  const value = (key) => cmdline.split(/\s+/).find((v) => v.startsWith(key + '='))?.slice(key.length + 1)
  const machineID = value('machine_id')
  const gateway = value('ip')?.split(':')[2] // ip=<address>::<gateway>:<mask>::eth0:off
  const metadataURL = value('metadata_url') || (gateway && `http://${gateway}:1338`)
  if (!metadataURL || !machineID) throw new Error('the kernel command line names no machine or no gateway')
  return { machineID, metadataURL }
}

// loadConfig asks the control plane, through the metadata service, what this
// host is to do. The VM boots before the control plane has recorded it, so a
// refusal is asked again for a while.
async function loadConfig() {
  const { machineID, metadataURL } = bootedAs(readFileSync('/proc/cmdline', 'utf8'))
  const deadline = Date.now() + 120_000
  for (;;) {
    let why
    try {
      const res = await fetch(new URL(`/session-host/${encodeURIComponent(machineID)}`, metadataURL), { signal: AbortSignal.timeout(10_000) })
      if (res.ok) return { ...await res.json(), metadata_url: metadataURL, machine_id: machineID }
      why = `${res.status}: ${(await res.text()).slice(0, 200)}`
    } catch (err) {
      why = err.message
    }
    if (Date.now() > deadline) throw new Error(`no configuration from the control plane: ${why}`)
    await new Promise((r) => setTimeout(r, 500))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.title = 'zwrm-session-host'
  process.on('unhandledRejection', (err) => log('unhandled rejection:', err?.stack || err))
  const dir = '/run/zwrm-sessions'
  prepareDirectories(dir)
  prepareVM()
  const config = await loadConfig()
  const host = new SessionHost(config, { dir, jail: confined(config) })
  // A host that doesn't know its own state any more serves nobody: everything
  // ends, the control plane sees that it stopped answering and replaces it.
  process.on('uncaughtException', (err) => {
    log('stopping:', err?.stack || err)
    for (const slot of host.slots) host.kill(slot, 'the host is stopping')
    setTimeout(() => process.exit(1), 500)
  })
  const port = await host.listen()
  log(`zwrm session host ${VERSION} listening on :${port}, up to ${host.max} conversations`)
}
