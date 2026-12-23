// One daemon process per session, and what carries requests to it. The session
// host (session-host.mjs, #2474) and the front of an agent's own computer
// (front.mjs, #2830) are both this: a slot is a process running server.mjs, reached
// over a Unix socket with a token of its own, that serves one session and then
// ends. What differs between the two is said by whoever extends Slots: how a
// process is started and cleaned up after (jail), what it is given (furnish),
// how many there may be and wait ready, and what may be asked of it.
//
// A jail has prepare(slot), start(slot) -> ChildProcess, taken(slot) when a
// session has it, memory(slot) in bytes, ranOutOfMemory(slot) and clean(slot)
// once the process is gone.

import { request as httpRequest } from 'node:http'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { pipeline } from 'node:stream'

const START_TIMEOUT_MS = 20_000
// The log lines a process may write at once and per second, and their length,
// unless its owner says otherwise.
const LOG_BURST = 200
const LOG_PER_SECOND = 10
const LOG_LINE = 1000
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'expect', 'content-length'])
// Where a request came from is this host's to say, not a process's.
const FROM_HEADERS = /^(x-forwarded-.*|x-real-ip|forwarded)$/

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const log = (...args) => console.log(new Date().toISOString(), ...args)

export function send(res, status, obj) {
  if (res.headersSent) return res.destroy()
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

export const passHeaders = (headers) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP_HEADERS.has(k) && !FROM_HEADERS.test(k)))

// bodyLength is how much body a request says it has, or -1 when it doesn't
// say: a body goes on only at a declared length, so what follows it on a
// connection is never read as something else.
export function bodyLength(req) {
  if (req.headers['transfer-encoding'] !== undefined) return -1
  const length = req.headers['content-length']
  if (length === undefined) return 0
  return /^\d{1,12}$/.test(length) ? Number(length) : -1
}

// relay passes an answer on. What can't be one is a 502 here, and so is a
// redirect: the daemon never sends one, and whoever followed it with this
// host's token could be led to another conversation.
export function relay(from, res) {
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
  constructor(prefix, { now = Date.now, burst = LOG_BURST, length = LOG_LINE } = {}) {
    this.prefix = prefix
    this.burst = burst
    this.length = length
    this.now = now
    this.left = burst
    this.at = now()
    this.dropped = 0
  }

  attach(stream) {
    let rest = ''
    stream.setEncoding('utf8').on('data', (text) => {
      const lines = (rest + text).split('\n')
      rest = lines.pop().slice(0, this.length)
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
    this.left = Math.min(this.burst, this.left + (now - this.at) * LOG_PER_SECOND / 1000)
    this.at = now
    if (this.left < 1) return false
    this.left--
    if (this.dropped > 0) {
      console.log(`${this.prefix()} (${this.dropped} lines left out)`)
      this.dropped = 0
    }
    console.log(`${this.prefix()} ${line.slice(0, this.length)}`)
    return true
  }
}

export class Slots {
  constructor({ dir, jail, max, spare = 0, startsAtOnce = availableParallelism(), startTimeoutMs = START_TIMEOUT_MS, logLimits } = {}) {
    this.dir = dir
    this.jail = jail
    this.max = max
    this.spare = spare
    this.startTimeoutMs = startTimeoutMs
    this.logLimits = logLimits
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

  // ---- what an owner adds ---------------------------------------------------

  // equip adds to a new slot what its owner keeps for it, unequip lets that go
  // as its process ends.
  equip() {}
  unequip() {}

  // furnish puts into a slot's directory what its process finds there: its
  // config, at least.
  async furnish() {}

  // hasRoom: whether another process may wait ready.
  hasRoom() { return true }

  // ---- processes ------------------------------------------------------------

  startSlot(jail = this.jail) {
    const n = this.nextSlot++
    const slot = { n, jail, dir: `${this.dir}/${n}`, token: randomBytes(24).toString('hex'), session: '', exited: false, killed: false }
    slot.socket = `${slot.dir}/agentd.sock`
    this.equip(slot)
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
    await this.furnish(slot)
    if (slot.killed) throw new Error('ended before it started')
    const child = slot.jail.start(slot)
    child.on('error', (err) => {
      // Without a process there is no exit to wait for.
      if (child.pid === undefined) void this.finish(slot, err.message)
      else log(`slot ${slot.n}: ${err.message}`)
    })
    child.on('exit', (code, signal) => void this.finish(slot, signal || `exit ${code}`))
    slot.child = child
    const lines = new LineLog(() => `[${slot.n}${slot.session ? ' ' + slot.session : ''}]`, this.logLimits)
    for (const stream of [child.stdout, child.stderr]) if (stream) lines.attach(stream)
    const deadline = Date.now() + this.startTimeoutMs
    for (;;) {
      if (slot.exited) throw new Error('the process ended while starting')
      if ((slot.socket.startsWith('\0') || existsSync(slot.socket)) && await this.ping(slot)) break
      if (Date.now() > deadline) throw new Error('the process did not start in time')
      await sleep(25)
    }
    this.startFailures = 0
  }

  // ask puts one question to a slot's process and reads its whole answer:
  // {status, headers, body} with the body as bytes. It fails when the process
  // is gone or, with a timeout, silent for that long.
  ask(slot, path, { method = 'GET', body, headers = {}, token = slot.token, timeout = 0 } = {}) {
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        socketPath: slot.socket,
        path,
        method,
        headers: { ...headers, host: 'agentd', authorization: `Bearer ${token}`, ...(body ? { 'content-length': String(body.length) } : {}) },
        agent: false,
        timeout,
      }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      })
      req.on('error', reject)
      req.on('timeout', () => req.destroy(new Error('the process did not answer in time')))
      req.end(body)
    })
  }

  async ping(slot) {
    try { return (await this.ask(slot, '/healthz', { timeout: 2000 })).status === 200 } catch { return false }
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
    this.unequip(slot)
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
    if (missing() <= 0 || this.slots.size >= this.max + this.spare || !this.hasRoom()) return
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

  // endAll ends every process and waits until nothing of them is left.
  async endAll(why) {
    this.draining = true
    const running = [...this.slots]
    for (const slot of running) this.kill(slot, why)
    await Promise.all(running.map((slot) => slot.gone))
  }

  // ---- requests -------------------------------------------------------------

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
      // As if the process itself had been asked and gone.
      if (!gone) return res.destroy()
      send(res, gone, { error: `${typeof why === 'function' ? why() : why}: ${err.message}` })
    })
    res.on('close', () => { if (!res.writableFinished) out.destroy() })
    if (length === 0) {
      req.resume()
      out.end()
    } else pipeline(req, out, () => {})
  }

  // proxy passes a request to a slot's process, and its answer back. gone is the
  // status for a process that ended between our look and the request; 0 breaks
  // the connection off, as the process would have.
  // chunked takes a body that doesn't say its length, too.
  proxy(slot, path, req, res, { onStatus, gone = 410, chunked = false } = {}) {
    const length = bodyLength(req)
    if (length < 0 && !chunked) return send(res, 411, { error: 'a body needs its length' })
    this.pass(req, res, length, httpRequest({
      socketPath: slot.socket,
      path,
      method: req.method,
      // keep-alive: otherwise the process closes the connection as soon as it
      // has answered, the request read or not.
      headers: { ...passHeaders(req.headers), host: 'agentd', authorization: `Bearer ${slot.token}`, ...(length < 0 ? {} : { 'content-length': String(length) }), connection: 'keep-alive' },
      agent: false,
    }), { gone, why: () => (slot.endedFor ? `the session's process is gone (${slot.endedFor})` : "the session's process is gone"), onStatus })
  }
}
