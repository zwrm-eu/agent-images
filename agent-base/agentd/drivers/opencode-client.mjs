// OpenCode server client (#1391): spawns `opencode serve` as a per-session
// child and speaks its v1 HTTP surface plus the /event SSE stream. Split from
// the driver so the HTTP/SSE mechanics are unit-testable against a fake
// server (ZWRM_OPENCODE_URL attach mode) without a binary on PATH.
//
// Why a child per session rather than one shared server: the daemon hosts one
// session at a time by design, the child's lifetime then equals the session's
// (no cross-session state to reason about), and a wedged server is killed
// with its session instead of poisoning the next one. The binary is
// Bun-compiled and cold-starts in well under a second.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const START_TIMEOUT_MS = 30_000
// One SSE drop is survivable (the server buffers nothing, but our state
// machine re-reads terminal state via GET /session). Ten consecutive failures
// with the child still alive means something is genuinely wrong.
const MAX_SSE_FAILURES = 10

export class OpenCodeHTTPError extends Error {
  constructor(status, body, path) {
    super(`opencode ${path} failed: HTTP ${status}${body ? ` ${body.slice(0, 300)}` : ''}`)
    this.status = status
    this.body = body
  }
}

export class OpenCodeServer {
  // opts: {bin, cwd, env, log, onEvent, onExit}
  // - attach mode: when env.ZWRM_OPENCODE_URL is set (tests), no child is
  //   spawned and close() kills nothing.
  constructor(opts) {
    this.opts = opts
    this.child = null
    this.baseURL = ''
    this.password = randomBytes(16).toString('hex')
    this.closed = false
    this.sseAbort = null
    // Settles once the spawned server is gone (at once in attach mode, where
    // there is none), for a wind-down that must not overlap a successor on
    // the same session (#2004).
    this.gone = new Promise((resolve) => { this.markGone = resolve })
    // Resolves the first time the /event stream is connected server-side, so
    // the driver can gate the first prompt on it: opencode's /event has NO
    // replay, and a completion that finishes before the subscription attaches
    // loses every message.part.updated — the turn then looks empty (an idle
    // with no assistant text). Rejects if the stream gives up before ever
    // connecting. Reconnects after the first do not touch this.
    this._subscribed = false
    this.subscribed = new Promise((resolve, reject) => {
      this._resolveSubscribed = resolve
      this._rejectSubscribed = reject
    })
    // close() and the failure budget can reject `subscribed` during bootstrap
    // — before the driver's construction gate has awaited it (a start()/create
    // failure calls close() first). A permanent no-op reaction keeps that from
    // surfacing as an unhandledRejection; a real awaiter still observes the
    // rejection through its own reaction.
    this.subscribed.catch(() => {})
  }

  async start() {
    const attach = this.opts.env?.ZWRM_OPENCODE_URL || process.env.ZWRM_OPENCODE_URL
    if (attach) {
      this.baseURL = attach.replace(/\/$/, '')
      this.password = this.opts.env?.OPENCODE_SERVER_PASSWORD || 'test'
      this.markGone()
      return
    }
    // --port 0 lets the kernel pick a free port; the listen line names it.
    // The password locks the server to this daemon: without it, any process
    // in the VM (i.e. the model, via bash) could drive the session API —
    // including answering its own permission asks.
    this.started = true
    const child = spawn(this.opts.bin, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd: this.opts.cwd,
      env: { ...this.opts.env, OPENCODE_SERVER_PASSWORD: this.password },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.child = child
    // Kept past close(), which drops this.child, for kill().
    this.proc = child
    let stderrTail = ''
    child.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000)
    })
    child.on('exit', (code, signal) => {
      this.markGone()
      if (this.closed) return
      this.closed = true
      this.sseAbort?.abort()
      const err = new Error(`opencode serve exited (code ${code}, signal ${signal}): ${stderrTail.trim().slice(-300)}`)
      // A crash during the subscribe window fails the construction gate now
      // rather than after its 15s timeout; harmless once already subscribed.
      if (!this._subscribed) this._rejectSubscribed(err)
      this.opts.onExit?.(err)
    })

    this.baseURL = await new Promise((resolve, reject) => {
      let out = ''
      const timer = setTimeout(() => {
        reject(new Error(`opencode serve did not report a listen address within ${START_TIMEOUT_MS / 1000}s: ${stderrTail.trim().slice(-300)}`))
      }, START_TIMEOUT_MS)
      child.stdout.on('data', (d) => {
        out += d.toString()
        const m = out.match(/listening on (http:\/\/[^\s]+)/)
        if (m) {
          clearTimeout(timer)
          resolve(m[1].replace(/\/$/, ''))
        }
      })
      // A process that never started has no exit event.
      child.once('error', (err) => {
        this.markGone()
        clearTimeout(timer)
        reject(new Error(`could not start ${this.opts.bin} in ${this.opts.cwd}: ${err.message}`))
      })
      child.once('exit', () => {
        clearTimeout(timer)
        reject(new Error(`opencode serve exited before listening: ${stderrTail.trim().slice(-300)}`))
      })
    })
  }

  authHeader() {
    return 'Basic ' + Buffer.from(`opencode:${this.password}`).toString('base64')
  }

  // request performs one JSON round-trip. Turn-carrying calls pass no timeout
  // (a turn legitimately takes minutes); teardown calls pass one so a wedged
  // server cannot hang /interrupt or shutdown (the codex rule).
  async request(method, path, body, { timeoutMS } = {}) {
    const ctrl = timeoutMS ? AbortSignal.timeout(timeoutMS) : undefined
    const res = await fetch(this.baseURL + path, {
      method,
      headers: {
        authorization: this.authHeader(),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(ctrl ? { signal: ctrl } : {}),
    })
    const text = await res.text()
    if (!res.ok) throw new OpenCodeHTTPError(res.status, text, path)
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }

  // startEvents subscribes to /event and dispatches each parsed event to
  // onEvent. Reconnects on stream drop — a dead event stream mid-turn would
  // otherwise wedge the session silently — and reports through onExit only
  // after MAX_SSE_FAILURES consecutive failures.
  startEvents() {
    void this.eventLoop()
  }

  async eventLoop() {
    let failures = 0
    while (!this.closed) {
      this.sseAbort = new AbortController()
      try {
        const res = await fetch(this.baseURL + '/event', {
          headers: { authorization: this.authHeader(), accept: 'text/event-stream' },
          signal: this.sseAbort.signal,
        })
        if (!res.ok || !res.body) throw new OpenCodeHTTPError(res.status, '', '/event')
        // Subscribed server-side: opencode registers the SSE client while
        // handling this request, before it responds, so a 200 here means any
        // event emitted from now on reaches us. Gate the first prompt on this.
        if (!this._subscribed) {
          this._subscribed = true
          this._resolveSubscribed()
        }
        // failures resets only once a stream DELIVERS something: a server
        // that accepts and immediately EOFs would otherwise reset the
        // counter every lap and reconnect forever without ever reporting
        // (review) — a wedged session with no error on any surface.
        let delivered = false
        let buf = ''
        const decoder = new TextDecoder()
        for await (const chunk of res.body) {
          buf += decoder.decode(chunk, { stream: true })
          let at
          while ((at = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, at)
            buf = buf.slice(at + 2)
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data: ')) continue
              let ev
              try {
                ev = JSON.parse(line.slice(6))
              } catch {
                continue
              }
              if (!delivered) {
                delivered = true
                failures = 0
              }
              try {
                this.opts.onEvent?.(ev)
              } catch (err) {
                this.opts.log?.(`opencode event handler failed: ${err?.stack || err}`)
              }
            }
          }
        }
        // Clean end of stream: the server closed it (shutdown or restart);
        // fall through to reconnect unless we are closing. An empty stream
        // still counts against the failure budget (see `delivered`).
        if (!delivered && !this.closed) {
          failures++
          if (failures >= MAX_SSE_FAILURES) {
            this.closed = true
            const e = new Error(`opencode event stream closed empty ${failures} times`)
            if (!this._subscribed) this._rejectSubscribed(e)
            this.opts.onExit?.(e)
            return
          }
        }
      } catch (err) {
        if (this.closed) return
        failures++
        this.opts.log?.(`opencode event stream dropped (${failures}/${MAX_SSE_FAILURES}): ${err?.message || err}`)
        if (failures >= MAX_SSE_FAILURES) {
          this.closed = true
          const e = new Error(`opencode event stream failed ${failures} times: ${err?.message || err}`)
          if (!this._subscribed) this._rejectSubscribed(e)
          this.opts.onExit?.(e)
          return
        }
      }
      if (!this.closed) await delay(Math.min(500 * (failures + 1), 3000))
    }
  }

  close() {
    if (this.closed && !this.child) return
    this.closed = true
    // A close before the first subscription must not leave a prompt gated on
    // `subscribed` forever.
    if (!this._subscribed) this._rejectSubscribed(new Error('opencode server closed before the event stream connected'))
    this.sseAbort?.abort()
    if (this.child) {
      try {
        this.child.kill('SIGTERM')
      } catch { /* already gone */ }
      const c = this.child
      // A server that ignores SIGTERM must not outlive its VM slot.
      setTimeout(() => {
        try { c.kill('SIGKILL') } catch { /* already gone */ }
      }, 5000).unref()
      this.child = null
    }
  }

  // kill stops the server outright (#2004: a retire that won't finish).
  kill() {
    try { this.proc?.kill('SIGKILL') } catch { /* already gone */ }
  }

  // waitGone resolves true once the server has exited after close(), false
  // if it outlives ms (close() SIGKILLs it 5s in regardless). A server
  // never spawned is gone already.
  async waitGone(ms) {
    if (!this.started) return true
    let timer
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms) })
    return await Promise.race([this.gone.then(() => true), late]).finally(() => clearTimeout(timer))
  }
}
