// The session host (#2474): the one process that runs as root in a VM the
// platform owns, where conversations of agents without a computer run. It
// starts, limits and ends one daemon process per live conversation
// (server.mjs with a `hosted` config; slots.mjs) and carries everything to and from it:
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
import { createHash, timingSafeEqual } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { bodyLength, log, passHeaders, relay, send, Slots } from './slots.mjs'

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const DEFAULT_PORT = 9924
const FIRST_UID = 20_000
const CGROUP_ROOT = '/sys/fs/cgroup'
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
// No conversation keeps its process longer than this, counted from when it
// took it: one that is in use stays with its process, and one that was taken
// over would stay forever. A spare waits as long as it has to.
const MAX_LIFETIME_MS = 12 * 3600_000
// How long a process that refused its session may take to pass on why.
const REFUSAL_RELAY_MS = 10_000

const run = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function meminfoMB(key) {
  try {
    return Math.floor(Number(readFileSync('/proc/meminfo', 'utf8').match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'))[1]) / 1024)
  } catch {
    return 0
  }
}

export class SessionHost extends Slots {
  // config: what the control plane answers (loadConfig). jail: how a process
  // is started and cleaned up after (confined, unconfined).
  constructor(config, { dir = '/run/zwrm-sessions', jail, freeMB = () => meminfoMB('MemAvailable'), totalMB = meminfoMB('MemTotal'), startsAtOnce, now = Date.now } = {}) {
    super({
      dir,
      jail,
      startsAtOnce,
      max: config.max_sessions > 0 ? config.max_sessions : Math.max(1, Math.floor((totalMB - HOST_MB) / PLANNED_MB)),
      spare: config.spare ?? SPARE,
    })
    this.config = config
    this.freeMB = freeMB
    // The clock a conversation's time on its process is measured by.
    this.now = now
    this.tokenDigest = createHash('sha256').update(config.token).digest()
    this.platform = new URL(config.platform_url)
    this.metadata = new URL(config.metadata_url)
  }

  // ---- processes ------------------------------------------------------------

  equip(slot) {
    // A user id is used once while the host runs, so nothing a process left
    // behind could ever belong to a later one.
    slot.uid = FIRST_UID + slot.n
    slot.takenAt = 0
    slot.requests = 0
    slot.identities = 10
    slot.identitiesAt = Date.now()
    slot.upstream = `${slot.dir}/up.sock`
    // Its own connections to the platform: what goes wrong on one is its own
    // conversation's alone.
    slot.agent = new (this.platform.protocol === 'https:' ? HTTPSAgent : HTTPAgent)({ keepAlive: true, maxSockets: MAX_CONNECTIONS })
  }

  unequip(slot) {
    slot.server?.close()
    slot.server?.closeAllConnections()
    slot.agent.destroy()
  }

  async furnish(slot) {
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
  }

  hasRoom() {
    return this.freeMB() >= MIN_FREE_MB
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
    this.proxy(slot, path, req, res, { onStatus: (status) => {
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
    } })
  }

  notStarted(req, res, err) {
    req.resume()
    send(res, 503, { error: `no process could be started: ${err.message}` })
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
    const ended = this.endAll('the host is stopping')
    this.server?.closeAllConnections()
    await new Promise((r) => (this.server ? this.server.close(r) : r()))
    await ended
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
