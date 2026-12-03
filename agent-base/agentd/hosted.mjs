// A conversation without a computer (#2474): the daemon runs as one process
// per live conversation on a session host, a VM the platform owns, instead of
// inside the agent's own VM. This module is what differs for the process:
//
//  - it has no network. The session host (session-host.mjs) gives it two Unix
//    sockets in a directory of its own: one it serves its API on, one that
//    reaches the platform and its own session's identity, nothing else;
//  - there is no volume. The conversation is kept in the control plane
//    (Transcript) and loaded from there when a process starts;
//  - it ends by itself soon after an answer (IdleRelease). The next message
//    starts another one, possibly on another host.

import { request, Agent } from 'node:http'
import { Readable } from 'node:stream'

import { entryWithoutScreens } from './event-bounds.mjs'

// The resume handle of every conversation kept in the control plane. The
// control plane stores and returns it like any other harness's handle; which
// conversation it means follows from the session's workspace.
export const TRANSCRIPT_HANDLE = 'transcript'

// hostedPath maps a URL the daemon would fetch onto the session host's
// socket: the platform under /platform, the metadata service's identity route
// under /identity. Everything else has no route.
export function hostedPath(url, { platformURL, metadataURL }) {
  const u = new URL(url)
  if (u.origin === new URL(platformURL).origin) return '/platform' + u.pathname + u.search
  if (u.origin === new URL(metadataURL).origin && u.pathname.startsWith('/agent/identity/')) return '/identity'
  throw new Error('this process can only reach the platform')
}

// hostedFetch is fetch over the session host's socket, for the credential
// broker. Redirects are never followed and bodies stream both ways.
export function hostedFetch({ socketPath, platformURL, metadataURL }) {
  // The session host allows 32 at once (MAX_CONNECTIONS).
  const agent = new Agent({ keepAlive: true, maxSockets: 24 })
  return (url, init = {}) => new Promise((resolve, reject) => {
    const headers = {}
    new Headers(init.headers).forEach((v, k) => { headers[k] = v })
    const body = init.body == null ? null : Buffer.from(init.body)
    if (body) headers['content-length'] = String(body.length)
    const req = request({
      socketPath,
      agent,
      path: hostedPath(url, { platformURL, metadataURL }),
      method: init.method || 'GET',
      headers,
      signal: init.signal || undefined,
    }, (res) => {
      const empty = [204, 205, 304].includes(res.statusCode)
      if (empty) res.resume()
      const out = new Headers()
      for (const [k, v] of Object.entries(res.headers)) out.set(k, Array.isArray(v) ? v.join(', ') : v)
      resolve(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, headers: out }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

// How much is sent to the control plane at once, as bytes of the request. A
// single larger entry goes alone.
const MAX_SAVE_BYTES = 4 << 20
const SAVE_ATTEMPTS = 8

// Transcript is the conversation as the harness keeps it: an append-only list
// of entries. The control plane holds the only copy; this one is what the
// running process knows. save() sends what the control plane doesn't have
// yet, and is awaited before a turn is reported finished, so whatever a
// client has seen answered is there for the next process.
export class Transcript {
  constructor({ url, sessionId, broker, log = () => {}, retryMs = 250, onLost = () => {} }) {
    this.url = url
    this.sessionId = sessionId
    this.broker = broker
    this.log = log
    this.retryMs = retryMs
    this.onLost = onLost
    this.batchBytes = MAX_SAVE_BYTES
    // entries() reads the harness's own list once it runs.
    this.source = () => this.loaded
    this.loaded = []
    this.saved = 0
    this.saving = null
    // Set when the control plane says the conversation isn't this process's
    // any more: another one took over, or it was deleted. Nothing is sent
    // after that, and the process ends (onLost). A batch sent twice, because
    // the answer to the first try got lost, is not that: the control plane
    // takes what it already has as it is.
    this.lost = false
  }

  async load() {
    const entries = []
    for (;;) {
      const res = await this.broker.request(`${this.url}?after=${entries.length}`, { signal: AbortSignal.timeout(15_000) }, this.sessionId)
      if (!res.ok) throw new Error(`loading the conversation returned ${res.status}`)
      const page = await res.json()
      if (!Array.isArray(page.entries)) throw new Error('the conversation came back in an unknown form')
      for (const e of page.entries) entries.push(JSON.parse(e))
      if (!page.more || page.entries.length === 0) break
    }
    this.loaded = entries
    this.saved = entries.length
    return entries
  }

  get unsaved() { return this.lost ? 0 : this.source().length - this.saved }

  // save sends what is new, in order. Calls made while one is running share
  // the next: it takes everything added meanwhile.
  save() {
    if (this.lost || this.unsaved === 0) return this.saving || Promise.resolve(true)
    if (this.saving) return this.saving.then(() => this.save())
    const run = this.send().finally(() => { if (this.saving === run) this.saving = null })
    this.saving = run
    return run
  }

  async send() {
    let failures = 0
    while (this.unsaved > 0) {
      const all = this.source()
      const batch = []
      let bytes = 0
      for (let i = this.saved; i < all.length; i++) {
        const json = JSON.stringify(entryWithoutScreens(all[i]))
        // As it is in the request, a string within JSON.
        const size = Buffer.byteLength(JSON.stringify(json)) + 1
        if (batch.length > 0 && bytes + size > this.batchBytes) break
        batch.push(json)
        bytes += size
      }
      let why
      try {
        const res = await this.broker.request(this.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ after: this.saved, entries: batch }),
          signal: AbortSignal.timeout(15_000),
        }, this.sessionId)
        if (res.ok) {
          await res.body?.cancel()
          this.saved += batch.length
          failures = 0
          continue
        }
        why = `${res.status}: ${(await res.text()).slice(0, 200)}`
        if (res.status === 413 && batch.length > 1) {
          this.batchBytes = Math.floor(bytes / 2)
          continue
        }
        if ([401, 403, 404, 409, 410, 413].includes(res.status)) {
          this.log(`the control plane no longer takes this conversation (${why}); not saving any more of it`)
          this.lost = true
          this.onLost()
          return false
        }
      } catch (err) {
        why = String(err?.message || err)
      }
      if (++failures >= SAVE_ATTEMPTS) {
        this.log(`saving the conversation failed ${failures} times (${why}); it is kept in memory and tried again`)
        return false
      }
      await new Promise((r) => setTimeout(r, Math.min(5000, this.retryMs * 2 ** (failures - 1))))
    }
    return true
  }
}

// IdleRelease ends the process once its conversation has been idle for a
// while and nothing is left to send, and lets a question nobody answers lapse
// so that it can.
export class IdleRelease {
  // idle(): since when (ms) nothing has been going on, or 0. waiting(): since
  // when the oldest question waits, or 0. expire(): give up on the questions.
  // release(): end the process; called once.
  constructor({ idleMs, waitMs, idle, waiting, expire, release, now = Date.now, tickMs = 1000 }) {
    Object.assign(this, { idleMs, waitMs, idle, waiting, expire, release, now })
    this.released = false
    this.timer = setInterval(() => this.tick(), tickMs)
    this.timer.unref()
  }

  tick() {
    if (this.released) return
    const waitingSince = this.waiting()
    if (waitingSince && this.now() - waitingSince >= this.waitMs) this.expire()
    const since = this.idle()
    if (!since || this.now() - since < this.idleMs) return
    this.released = true
    clearInterval(this.timer)
    this.release()
  }
}
