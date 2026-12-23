// zwrm-agentd, the session daemon of an agent's own computer (#709, #2830): what
// the VM's init starts and the control plane talks to, on the daemon's port with
// the daemon's token. A session itself runs in a process of its own (server.mjs),
// started and reached through slots.mjs like a session host's:
//
//   control plane ── HTTP, daemon token ──▶ front ── Unix socket, the process's
//                                            own token ──▶ the session's process
//   the session's process ── its own identity ──▶ the platform (events, tools)
//   zwrm CLI, terminals ── 127.0.0.1:9925 ──▶ front ── the workspace's identity
//
// What is about the computer as a whole the front answers itself, once: files,
// skills, the desktop, memory (computer.mjs), and who the workspace is
// (credential-broker.mjs).
//
// A process has one session and ends after it, so sessions share no
// environment, credentials, permissions or parks. They do share the computer:
// one user, one volume. They are one agent's work for the same people, and a
// process here is no wall between them, unlike on a session host.
//
// How many run at once is the spec's to say (max_sessions, one unless set) and
// the harness's (drivers/limits.mjs). A second one past that is refused as it
// always was.

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { computerState, handleComputer, handleUpgrade } from './computer.mjs'
import { CredentialBroker } from './credential-broker.mjs'
import { checkCreate } from './create-spec.mjs'
import { HARNESS_LIMITS } from './drivers/limits.mjs'
import { parseBody, readRaw } from './http-api.mjs'
import { log, send, Slots } from './slots.mjs'

const DEFAULT_PORT = 9924
// The boot has as long as the control plane waits for a daemon.
const START_TIMEOUT_MS = 60_000
// How long a session's process may take to answer for itself. Where one runs at
// a time it has what the control plane waits, and then the daemon has not
// answered, as ever; where several may, it must not hold up what is said of the
// others, and the shortest the control plane waits for that is 3 s
// (backgroundTasksProbeTimeout).
const ALONE_MS = 14_000
const AMONG_OTHERS_MS = 1500
// How long a process whose session didn't start has to send why.
const REFUSED_MS = 5000
// How long a stop waits for the sessions to say goodbye before it ends them.
const STOP_MS = 12_000
// Finished sessions the control plane can still ask about once their process is
// gone, where several run.
const FINISHED_KEPT = 32
// Finished sessions whose process still waits to deliver their events, each of
// them as big as one that works.
const UNDELIVERED_KEPT = 4
// Marks what a session's process starts, by an environment variable it hands down.
const MARK = 'ZWRM_AGENTD_SLOT'

const isDone = (state) => state === 'ended' || state === 'error'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// conversation names what a harness writes a session to: pi's handle is a file,
// claude's an id.
const conversation = (harness, handle) => (typeof handle !== 'string' || !handle ? '' : harness === 'pi' ? resolve(handle) : handle)
const digest = (text) => createHash('sha256').update(text).digest()

// marked lists the processes that carry a slot's mark.
function marked(mark) {
  const pids = []
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    try {
      if (`\0${readFileSync(`/proc/${pid}/environ`, 'latin1')}`.includes(`\0${MARK}=${mark}\0`)) pids.push(Number(pid))
    } catch {} // gone, or not this user's
  }
  return pids
}

// sideBySide starts a session's process as the front's own user, with the
// front's environment.
export function sideBySide() {
  return {
    async prepare(slot) { mkdirSync(slot.dir, { recursive: true, mode: 0o700 }) },
    taken() {},
    start: (slot) => spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
      env: {
        ...process.env,
        ZWRM_AGENTD_CONFIG: `${slot.dir}/config.json`,
        ...(slot.harness ? { ZWRM_AGENTD_HARNESSES: slot.harness } : {}),
        [MARK]: slot.mark,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    }),
    memory: () => 0,
    ranOutOfMemory: () => false,
    // clean: a process that ended in good order stopped its harness first. One
    // that did not may have left it running, on a transcript the next session
    // goes on with: what it started ends too.
    async clean(slot) {
      await rm(slot.dir, { recursive: true, force: true })
      if (!slot.child || slot.child.exitCode === 0) return
      for (let i = 0; i < 50; i++) {
        const left = marked(slot.mark)
        if (left.length === 0) return
        for (const pid of left) try { process.kill(pid, 'SIGKILL') } catch {}
        await sleep(100)
      }
      slot.stuck = true
      throw new Error('something it started would not end')
    },
  }
}

export class Front extends Slots {
  // config: the daemon's spec from the boot config, with where the metadata
  // service is and which machine this is.
  constructor(config, { dir = mkdtempSync(join(tmpdir(), 'zwrm-agentd-')), jail = sideBySide(), limits = HARNESS_LIMITS, brokerPort = 9925, exit = (code) => process.exit(code) } = {}) {
    super({
      dir,
      jail,
      max: Number.isInteger(config.max_sessions) && config.max_sessions > 1 ? config.max_sessions : 1,
      startTimeoutMs: START_TIMEOUT_MS,
      // Its output is this daemon's own log: none of it is left out, and a
      // process never waits for it.
      logLimits: { burst: Infinity, length: 64 * 1024 },
    })
    this.config = config
    this.limits = limits
    this.brokerPort = brokerPort
    this.exit = exit
    this.tokenDigest = digest(config.token)
    this.process = randomUUID()
    this.finished = new Map() // session id -> what is still known of it
    this.order = 0 // counts sessions' ends and losses, as they are learned of
    // Something a session left behind could not be ended: no other session may
    // start next to it.
    this.wedged = false
  }

  // ---- processes ------------------------------------------------------------

  equip(slot) {
    slot.mark = randomUUID()
    // An abstract socket: nothing an agent deletes cuts a session off.
    slot.socket = `\0zwrm-agentd-${randomBytes(16).toString('hex')}`
    // What the process last said of its session (its /healthz).
    slot.seen = null
    // Its last word, kept for when it can't be asked any more (tellFront).
    slot.said = null
    // What it loaded, or reserved for the session it is to have; the
    // conversation that session goes on with; the bearer its tools carry.
    slot.harness = ''
    slot.resumes = ''
    slot.bearer = ''
    // When its session ended, and when its events were lost, by order.
    slot.ended = 0
    slot.lost = 0
    // A create is under way in it; its session began there; it is on its way out.
    slot.creating = false
    slot.began = false
    slot.leaving = false
    slot.dropped = false
  }

  async furnish(slot) {
    writeFileSync(`${slot.dir}/config.json`, JSON.stringify({
      token: slot.token,
      socket: slot.socket,
      port: this.port,
      platform_url: this.config.platform_url,
      metadata_url: this.config.metadata_url,
      machine_id: this.config.machine_id,
    }), { mode: 0o600 })
  }

  // begin starts a process, for one harness when that is known: what it
  // doesn't load is memory saved.
  begin(harness = '') {
    const slot = this.startSlot()
    slot.harness = harness
    slot.ready.then(() => {
      slot.child.on('message', (said) => {
        if (said.bearer) {
          slot.bearer = said.bearer
          return
        }
        slot.said = said
        const { state, sdk_session_id } = said.snapshot
        slot.seen = { ...slot.seen, sdk_session_id, ...(isDone(state) ? { state } : {}) }
        this.note(slot, isDone(state), said.undeliverable)
        this.tidy()
      })
      // The process has read it.
      return rm(slot.dir, { recursive: true, force: true })
    }).catch(() => {})
    return slot
  }

  // unequip: a process is gone. If it had a session that nobody ended, the
  // front answers for that from now on.
  unequip(slot) {
    if (!slot.began || slot.leaving || this.sessions.has(slot.session)) return
    const snapshot = slot.said?.snapshot
    const state = isDone(snapshot?.state) ? snapshot.state : 'error'
    const delivered = isDone(snapshot?.state) && snapshot.queued_events === 0 && !slot.said.undeliverable
    this.note(slot, true, !delivered)
    this.keep(slot, { ...snapshot, state }, !delivered)
    const events = delivered ? 0 : snapshot?.queued_events ?? 0
    if (events > 0) {
      this.finished.get(slot.session).dropped_events = events
      log(`session ${slot.session}: ${events} event(s) the control plane never got went with its process`)
    }
  }

  // note keeps the order in which sessions ended, and were lost.
  note(slot, ended, lost) {
    if (ended) slot.ended ||= ++this.order
    if (lost) slot.lost ||= ++this.order
  }

  async finish(slot, how) {
    await super.finish(slot, how)
    if (slot.stuck) this.wedged = true
    this.leaveIfWedged()
  }

  // leaveIfWedged ends the daemon as soon as no session needs it any more:
  // the control plane then boots the computer anew.
  leaveIfWedged() {
    if (!this.wedged || this.draining || this.live().length > 0) return
    log('FATAL: something a session started would not end; exiting so no second harness can start on its transcript')
    this.exit(1)
  }

  // ---- sessions -------------------------------------------------------------

  // live: the processes whose session goes on or is being created, oldest first.
  live() {
    return [...this.slots].filter((s) => !s.exited && !s.leaving && (s.creating || (s.began && !isDone(this.stateOf(s)))))
  }

  stateOf(slot) {
    return slot.seen?.state ?? null
  }

  // look asks a process how its session is.
  async look(slot, timeout = this.max > 1 ? AMONG_OTHERS_MS : ALONE_MS) {
    try {
      const { status, body } = await this.ask(slot, '/healthz', { timeout })
      slot.silent = false
      // It is ending after a harness that would not stop.
      if (status !== 200) slot.ending = true
      else {
        slot.seen = JSON.parse(body)
        if (slot.began) this.note(slot, isDone(slot.seen.state), slot.seen.undeliverable_session)
      }
    } catch {
      slot.silent = !slot.exited
    }
  }

  // keep records a session whose process is gone or going.
  keep(slot, snapshot, undeliverable) {
    const id = slot.session
    this.finished.delete(id)
    this.finished.set(id, {
      n: slot.n,
      ended: slot.ended,
      lost: slot.lost,
      id,
      state: snapshot.state,
      harness: slot.seen?.harness ?? slot.harness,
      background_tasks: 0,
      process: slot.seen?.process ?? null,
      undeliverable: Boolean(undeliverable),
      snapshot: { session_id: id, harness: slot.harness, sdk_session_id: null, last_seq: 0, queued_events: 0, last_result: null, active_turn_id: null, setup_pending: false, held_messages: 0, ...snapshot, pending_permissions: [], pending_parks: [], background_tasks: 0, control: '', pending_contexts: 0 },
    })
    while (this.finished.size > FINISHED_KEPT) this.finished.delete(this.finished.keys().next().value)
  }

  // dismiss ends a process whose session is over: it sends what it still can
  // and stops.
  dismiss(slot) {
    slot.leaving = true
    if (this.sessions.get(slot.session) === slot) this.sessions.delete(slot.session)
    slot.child?.kill('SIGTERM')
  }

  // tidy ends the processes of finished sessions where several run: once the
  // control plane has all of one's events, or can't get them any more, only
  // what is known of it is kept. The last session's process stays until the
  // next one begins. Of those whose events don't get through only so many wait.
  tidy() {
    if (this.max > 1) {
      const over = [...this.slots].filter((s) => s.began && !s.leaving && !s.exited && !s.dropped && isDone(s.said?.snapshot?.state)).sort((a, b) => a.ended - b.ended)
      const last = this.live().length === 0 ? over.at(-1) : null
      const waiting = over.filter(({ said }) => said.snapshot.queued_events > 0 && !said.undeliverable)
      for (const slot of over) {
        if (slot === last || waiting.includes(slot)) continue
        this.keep(slot, slot.said.snapshot, slot.said.undeliverable)
        this.dismiss(slot)
      }
      // It tries once more on its way out, while the front answers for it;
      // unequip says what came of that.
      for (const slot of waiting.slice(0, -UNDELIVERED_KEPT)) {
        slot.dropped = true
        this.keep(slot, slot.said.snapshot, false)
        this.sessions.delete(slot.session)
        slot.child.kill('SIGTERM')
      }
    }
    this.leaveIfWedged()
  }

  // replaced: another session began. Those that finished before it are over for
  // good where one runs at a time; where several do, each is kept until the
  // control plane has had its end.
  replaced(by) {
    this.finished.delete(by.session)
    if (this.max > 1) return this.tidy()
    this.finished.clear()
    for (const slot of [...this.slots]) if (slot !== by && slot.began && !slot.leaving) this.dismiss(slot)
  }

  async create(req, res) {
    const raw = await readRaw(req)
    const spec = parseBody(raw) ?? {}
    // Asked here, of every harness the computer can host: a session's process
    // may have loaded only its own.
    checkCreate(spec, { modes: this.modes })
    const harness = spec.harness || 'claude'
    const refuse = (error, holder) => send(res, 409, { error, active_session: holder.creating ? null : holder.session })

    for (;;) {
      const began = [...this.slots].filter((s) => s.began && !s.leaving && !s.exited)
      await Promise.all(began.map((s) => this.look(s)))
      // What a process left behind goes before anything starts next to it.
      const going = [...this.slots].filter((s) => s.exited || s.ending)
      if (going.length === 0) break
      await Promise.all(going.map((s) => s.gone))
    }
    if (this.draining) return res.destroy()
    if (this.wedged) return send(res, 503, { error: 'something an earlier session started would not end; no other can start beside it' })

    // From here to taking a process nothing is awaited: two creates never
    // count the same place, harness or conversation.
    const live = this.live()
    const limit = this.limits[harness]
    const alike = live.filter((s) => s.harness === harness)
    const busy = 'a session is already active'
    const same = live.find((s) => s.session === spec.session_id)
    // Alone, a process that doesn't answer is a daemon that doesn't.
    if (this.max === 1 && live[0]?.silent) return res.destroy()
    if (same) return refuse(busy, same)
    if (this.max > 1 && alike.length >= limit.max) return refuse(limit.why, alike[0])
    if (live.length >= this.max) return refuse(busy, live[0])
    const resumes = conversation(harness, spec.resume_sdk_session_id)
    const writer = resumes && alike.find((s) => conversation(harness, s.seen?.sdk_session_id || s.resumes) === resumes)
    if (writer) return refuse('another session on this computer is still writing that conversation', writer)

    const slot = [...this.slots].find((s) => !s.session && !s.exited && !s.killed && !s.leaving && (!s.harness || s.harness === harness)) ?? this.begin(harness)
    slot.creating = true
    slot.session = spec.session_id
    slot.harness = harness
    slot.resumes = resumes

    let answer
    try {
      await slot.ready
    } catch (err) {
      return send(res, 503, { error: `no process could be started for the session: ${err.message}` })
    }
    try {
      await this.look(slot, ALONE_MS)
      answer = await this.ask(slot, '/v1/sessions', { method: 'POST', body: raw })
    } catch {
      // It is gone, and so is what it could have answered.
      return res.destroy()
    }
    slot.creating = false
    if (answer.status !== 201) {
      // Its place, harness and conversation are free again; the process has
      // set something up and takes no other session.
      slot.leaving = true
      setTimeout(() => this.dismiss(slot), REFUSED_MS).unref()
      return this.reply(res, answer)
    }
    slot.seen = { ...slot.seen, state: JSON.parse(answer.body).state, harness }
    slot.began = true
    this.sessions.set(slot.session, slot)
    this.replaced(slot)
    this.reply(res, answer)
  }

  // ---- requests -------------------------------------------------------------

  reply(res, { status, headers, body }) {
    if (res.destroyed) return
    res.writeHead(status, { 'content-type': headers['content-type'] ?? 'application/json' })
    res.end(body)
  }

  authorized(req) {
    const header = req.headers.authorization || ''
    if (!header.startsWith('Bearer ')) return false
    return timingSafeEqual(digest(header.slice(7).trim()), this.tokenDigest)
  }

  async handle(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost')
      // A harness's own tools call these with their session's bearer, not the
      // daemon's token (#1392).
      if (req.method === 'POST' && url.pathname.startsWith('/v1/platform-tools/')) return await this.platformTool(req, res, url)
      if (!this.authorized(req)) return send(res, 401, { error: 'unauthorized' })
      if (req.method === 'GET' && url.pathname === '/healthz') return await this.health(res)
      if (await handleComputer(req, res, url) !== false) return
      const parts = url.pathname.split('/').filter(Boolean)
      if (parts[0] !== 'v1' || parts[1] !== 'sessions') return send(res, 404, { error: 'not found' })
      if (req.method === 'POST' && parts.length === 2) return await this.create(req, res)
      const slot = this.sessions.get(parts[2])
      if (slot) return this.proxy(slot, req.url, req, res, { gone: 0, chunked: true })
      const over = this.finished.get(parts[2])
      if (over) return this.answerFor(over, req, res, parts)
      send(res, 404, { error: 'no such session' })
    } catch (err) {
      if (err?.status) return send(res, err.status, { error: err.message, ...(err.fields || {}) })
      log('request failed:', err?.stack || err)
      if (!res.headersSent) send(res, 500, { error: 'internal error' })
    }
  }

  // platformTool: the session is the one whose bearer it is, which its process
  // said. The answer to a wait comes when the wait is over, hours later or
  // after a snapshot, so nothing here times out.
  async platformTool(req, res, url) {
    const header = req.headers.authorization || ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const slot = [...this.slots].find((s) => s.bearer && !s.exited && timingSafeEqual(digest(token), digest(s.bearer)))
    if (!slot) return send(res, 401, { error: 'unauthorized' })
    const body = await readRaw(req)
    let answer
    try {
      answer = await this.ask(slot, url.pathname, { method: 'POST', body, token, headers: { 'content-type': 'application/json' } })
    } catch {
      return res.destroy()
    }
    this.reply(res, answer)
  }

  // answerFor speaks for a finished session whose process is gone, in the
  // answers a finished session has always given.
  answerFor(over, req, res, parts) {
    req.resume()
    const action = parts[3]
    if (req.method === 'GET' && parts.length === 3) return send(res, 200, over.snapshot)
    if (req.method === 'POST' && action === 'end') return send(res, 202, { ending: true })
    if (req.method === 'POST' && action === 'parks') return send(res, 404, { error: 'no pending park' })
    if (req.method === 'POST' && action === 'permissions') return send(res, 404, { error: 'no pending permission request' })
    send(res, 409, { error: 'session is finished', state: over.state })
  }

  async health(res) {
    const began = () => [...this.sessions.values()].filter((s) => !s.exited)
    const asked = began()
    await Promise.all(asked.map((s) => this.look(s)))
    // Alone, it is the daemon: silent is silent.
    if (this.max === 1 && asked[0]?.silent) return res.destroy()

    const sessions = [
      ...[...this.finished.values()].map(({ snapshot, ...rest }) => rest),
      ...began().map((s) => ({
        n: s.n,
        ended: s.ended,
        lost: s.lost,
        id: s.session,
        state: s.seen.state,
        harness: s.seen.harness,
        background_tasks: s.seen.background_tasks ?? 0,
        process: s.seen.process,
        undeliverable: Boolean(s.seen.undeliverable_session),
        // It didn't answer this time: what is said of it is what was last known.
        ...(s.silent ? { unresponsive: true } : {}),
      })),
    ].sort((a, b) => a.n - b.n)
    const live = sessions.filter((s) => !isDone(s.state))
    // The fields for one session: the oldest one that runs, else the last that
    // finished. Whoever knows of several reads `sessions`.
    const latest = (list, by) => list.toSorted((a, b) => a[by] - b[by]).at(-1)
    const lead = live[0] ?? latest(sessions, 'ended')
    const lost = lead?.undeliverable ? lead : latest(sessions.filter((s) => s.undeliverable), 'lost')
    send(res, 200, {
      ok: true,
      version: this.version,
      process: lead?.process ?? this.process,
      caps: this.caps,
      active_session: live[0]?.id ?? null,
      state: lead?.state ?? null,
      undeliverable_session: lost?.id ?? null,
      background_tasks: lead?.background_tasks ?? 0,
      sessions: sessions.map(({ n, ended, lost, ...rest }) => rest),
      max_sessions: this.max,
      harness_limits: Object.fromEntries(Object.entries(this.limits).map(([name, { max }]) => [name, Math.min(max, this.max)])),
      ...await computerState(),
    })
  }

  // ---- the daemon -----------------------------------------------------------

  // listen: the daemon is up once a session can start. Its first process loads
  // every harness, and with them says what this build can do.
  async listen(port = Number(this.config.port) || DEFAULT_PORT, address = '0.0.0.0') {
    this.port = port
    this.broker = new CredentialBroker({
      metadataURL: this.config.metadata_url,
      machineID: this.config.machine_id,
      platformURL: this.config.platform_url,
      workspaceOnly: true,
      diagnostic: (message) => log('identity renewal:', message),
    })
    await this.broker.start(this.brokerPort)
    this.server = createServer((req, res) => void this.handle(req, res))
    this.server.on('upgrade', (req, socket, head) => void handleUpgrade(req, socket, head, (r) => this.authorized(r)))
    const first = this.begin()
    await first.ready
    const { version, caps, harness_modes: modes } = JSON.parse((await this.ask(first, '/healthz', { timeout: ALONE_MS })).body)
    this.version = version
    this.modes = modes
    // 'several-sessions' (#2830): /healthz says each session's own state
    // (sessions), how many may run at once (max_sessions) and how many of each
    // harness (harness_limits). It says nothing of whether more than one may.
    this.caps = [...caps, 'several-sessions']
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, address, resolve)
    })
    return this.server.address().port
  }

  // stop ends the daemon in order: every session says its goodbye, all at the
  // same time.
  async stop() {
    if (this.draining) return
    this.draining = true
    this.server?.close()
    const running = [...this.slots]
    for (const slot of running) slot.child ? slot.child.kill('SIGTERM') : this.kill(slot, 'the daemon is stopping')
    const gone = Promise.all(running.map((s) => s.gone))
    await Promise.race([gone, sleep(STOP_MS)])
    for (const slot of running) if (!slot.exited) this.kill(slot, 'the daemon is stopping')
    await gone
    this.server?.closeAllConnections()
    await this.broker?.close()
    await rm(this.dir, { recursive: true, force: true })
  }
}

// readConfig is the daemon's spec from the boot config, with what the kernel's
// command line says of this machine.
function readConfig(file) {
  if (!file) throw new Error('ZWRM_AGENTD_CONFIG is not set')
  let config
  try {
    config = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`failed to read daemon config ${file}: ${err.message}`)
  }
  if (typeof config.token !== 'string' || config.token === '') throw new Error(`daemon config ${file} has no token`)
  const kernel = readFileSync('/proc/cmdline', 'utf8').split(/\s+/)
  const value = (key) => kernel.find((v) => v.startsWith(`${key}=`))?.slice(key.length + 1)
  return { ...config, metadata_url: config.metadata_url || value('metadata_url'), machine_id: config.machine_id || value('machine_id') }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // An agent's `pkill -x node` or `pkill -f node` must not reach the daemon: it
  // runs under the same user and nothing restarts it.
  process.title = 'zwrm-agentd'
  // Log and go on: an unexpected throw must not take the sessions down.
  process.on('unhandledRejection', (err) => log('unhandled rejection:', err?.stack || err))
  process.on('uncaughtException', (err) => log('uncaught exception:', err?.stack || err))
  try {
    const front = new Front(readConfig(process.env.ZWRM_AGENTD_CONFIG))
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.on(signal, () => {
        log(`${signal}: shutting down`)
        void front.stop().finally(() => process.exit(0))
      })
    }
    const port = await front.listen()
    log(`zwrm-agentd ${front.version} listening on :${port}, up to ${front.max} session(s) at once`)
  } catch (err) {
    // Not up at all is what the init and the control plane can see; a daemon
    // without a port or a process only looks launched.
    console.error(`zwrm-agentd failed to start: ${err?.message || err}`)
    process.exit(1)
  }
}
