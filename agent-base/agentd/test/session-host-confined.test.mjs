// What shuts a session host's processes in (#2474), tried from inside one:
// every test below is what a process could try once something hostile runs in
// it. Needs root, the image's layout and a cgroup tree of its own, so it runs
// in the session host's image (scripts/test-session-host.sh) and is skipped
// anywhere else.

import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { confined, prepareDirectories, SessionHost } from '../session-host.mjs'
import { FakePlatform } from './fake-platform.mjs'

const skip = process.env.SESSION_HOST_CONFINED_TEST ? false : 'runs in the session host image only'
let platform, host, config
const DIR = '/run/zwrm-sessions'

before(async () => {
  if (skip) return
  prepareDirectories(DIR)
  platform = await new FakePlatform().start()
  config = {
    token: 't', platform_url: platform.url, metadata_url: platform.url, machine_id: 'host-1',
    max_sessions: 10, spare: 2, idle_seconds: 60, wait_seconds: 60,
  }
  host = new SessionHost(config, { dir: DIR, jail: confined(config), freeMB: () => 10_000 })
  host.port = await host.listen(0, '127.0.0.1')
})
after(async () => {
  await host?.close()
  await platform?.stop()
})

const call = (method, path, body) => fetch(`http://127.0.0.1:${host.port}${path}`, {
  method, headers: { authorization: 'Bearer t' }, ...(body ? { body: JSON.stringify(body) } : {}),
})

// hostile is a process of the host's that runs a script instead of the
// daemon. It answers /healthz, so the host takes it for a ready one.
async function hostile(script, { memoryMB = 200, session = '' } = {}) {
  const jail = confined({ ...config, memory_mb: memoryMB })
  const hostileJail = {
    ...jail,
    start: (slot) => jail.start(slot, ['-e', `
      const fs = require('node:fs'), http = require('node:http'), net = require('node:net')
      const cfg = JSON.parse(fs.readFileSync(process.env.ZWRM_AGENTD_CONFIG))
      const tryIt = (name, f) => { try { console.log(name, 'OK', String(f()).slice(0, 80)) } catch (e) { console.log(name, e.code || e.message) } }
      let answer = (req, res) => res.end('{}')
      http.createServer((req, res) => req.url === '/healthz' ? res.end('{}') : answer(req, res)).listen(cfg.hosted.socket)
      ;(async () => { ${script} })().catch((e) => console.log('failed', e)).finally(() => console.log('DONE'))`]),
  }
  const lines = []
  const log = console.log
  let slot
  console.log = (...a) => { lines.push(a.join(' ')); log(...a) }
  try {
    slot = host.startSlot(hostileJail)
    slot.session = session
    if (session) {
      slot.takenAt = host.now()
      host.sessions.set(session, slot)
    }
    await slot.ready.catch(() => {})
    const deadline = Date.now() + 10_000
    while (!slot.exited && !lines.some((l) => l.endsWith(' DONE')) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  } finally {
    console.log = log
  }
  return { slot, out: lines.filter((l) => l.startsWith(`[${slot.n}`)).map((l) => l.replace(/^\[[^\]]*\] /, '')).join('\n') }
}

async function end(slot) {
  host.kill(slot)
  await slot.gone
}

test('a confined process answers a conversation', { skip }, async () => {
  const r = await call('POST', '/s/c1/v1/sessions', platform.spec('c1'))
  assert.equal(r.status, 201, await r.text())
  platform.reply = (body) => (body.messages.at(-1).role === 'tool' ? 'Found.' : { tool: 'mcp__zwrm__lookup', args: {} })
  await call('POST', '/s/c1/v1/sessions/c1/messages', { text: 'Hi' })
  await platform.idle('c1')
  assert.equal(platform.of('c1', 'sdk.result')[0].payload.result, 'Found.')
  const slot = host.sessions.get('c1')
  const pids = readFileSync(`/sys/fs/cgroup/zwrm/${slot.n}/cgroup.procs`, 'utf8').trim().split('\n')
  assert.ok(pids.length >= 2, 'the launcher and the process are in the cgroup')
  const status = readFileSync(`/proc/${pids.at(-1)}/status`, 'utf8')
  assert.match(status, new RegExp(`^Uid:\\s+${slot.uid}\\s+${slot.uid}\\s+${slot.uid}\\s+${slot.uid}$`, 'm'))
  assert.match(status, new RegExp(`^Gid:\\s+${slot.uid}\\s+${slot.uid}\\s+${slot.uid}\\s+${slot.uid}$`, 'm'))
  for (const set of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) assert.match(status, new RegExp(`^${set}:\\s+0+$`, 'm'))
  assert.match(status, /^NoNewPrivs:\s+1$/m)
  assert.equal(readFileSync(`/proc/${pids.at(-1)}/oom_score_adj`, 'utf8').trim(), '500')
})

test('it has no network but its own loopback', { skip }, async () => {
  const port = new URL(platform.url).port
  const { slot, out } = await hostile(`
    const dial = (host, port) => new Promise((r) => net.connect({ host, port, timeout: 2000 }).on('connect', () => r('connected')).on('error', (e) => r(e.code)).on('timeout', () => r('timeout')))
    console.log('devices', Object.keys(require('node:os').networkInterfaces()).join())
    console.log('platform', await dial('127.0.0.1', ${port}))
    console.log('metadata', await dial('169.254.169.254', 80))
    console.log('internet', await dial('1.1.1.1', 443))`)
  assert.match(out, /^devices lo$/m)
  // The same address as the platform's, in another network: nothing is there.
  assert.match(out, /^platform ECONNREFUSED$/m)
  assert.match(out, /^metadata ENETUNREACH$/m)
  assert.match(out, /^internet ENETUNREACH$/m)
  await end(slot)
})

test('its file system holds node, the daemon and its own directory', { skip }, async () => {
  const other = host.sessions.get('c1')
  const { slot, out } = await hostile(`
    const list = (p) => { try { return fs.readdirSync(p).sort().join() } catch (e) { return e.code } }
    for (const p of ['/', '/usr', '/usr/bin', '/usr/local/bin', '/run', '/run/zwrm-sessions', '/dev', '/opt', '/old', '/tmp']) console.log(p, '=', list(p))
    console.log('pids =', fs.readdirSync('/proc').filter((n) => /^\\d+$/.test(n)).join())
    tryIt('cmdline', () => fs.readFileSync('/proc/cmdline'))
    tryIt('sysctl', () => fs.readdirSync('/proc/sys'))
    tryIt('other', () => fs.readdirSync('${other.dir}'))
    tryIt('code', () => fs.writeFileSync('/opt/zwrm-agentd/server.mjs', ''))
    tryIt('root', () => fs.writeFileSync('/x', ''))
    tryIt('lib', () => fs.writeFileSync('/usr/lib/x', ''))
    fs.writeFileSync('/tmp/run', '#!/usr/local/bin/node\\n', { mode: 0o755 })
    const { spawnSync } = require('node:child_process')
    for (const cmd of ['/bin/sh', '/usr/bin/perl', '/tmp/run']) console.log('exec', cmd, spawnSync(cmd, ['-c', 'true']).error?.code)
    for (const f of ['setuid', 'setgid']) tryIt(f, () => process[f](0))`)
  assert.match(out, /^\/ = dev,lib,(lib64,)?old,opt,proc,run,tmp,usr$/m, out)
  assert.match(out, /^\/usr\/bin = setpriv$/m)
  assert.match(out, /^\/usr\/local\/bin = node$/m)
  assert.match(out, new RegExp(`^/run/zwrm-sessions = ${slot.n}$`, 'm'))
  assert.match(out, /^\/dev = null,random,urandom,zero$/m)
  assert.match(out, /^\/opt = zwrm-agentd$/m)
  for (const empty of ['/old', '/tmp']) assert.match(out, new RegExp(`^${empty} = $`, 'm'))
  assert.match(out, /^pids = 1$/m)
  for (const what of ['cmdline', 'sysctl', 'other']) assert.match(out, new RegExp(`^${what} ENOENT$`, 'm'), out)
  for (const what of ['code', 'root', 'lib']) assert.match(out, new RegExp(`^${what} (EACCES|EROFS)$`, 'm'), out)
  assert.match(out, /^exec \/bin\/sh ENOENT$/m)
  assert.match(out, /^exec \/usr\/bin\/perl ENOENT$/m)
  assert.match(out, /^exec \/tmp\/run EACCES$/m)
  for (const what of ['setuid', 'setgid']) assert.match(out, new RegExp(`^${what} EPERM$`, 'm'), out)
  await end(slot)
})

test('it cannot fill the disk, and what it leaves behind goes with it', { skip }, async () => {
  const { slot, out } = await hostile(`
    const fill = (dir) => { const b = Buffer.alloc(1 << 20); let n = 0; try { for (; n < 100; n++) fs.writeFileSync(dir + '/f' + n, b) } catch (e) { return n + ' MB ' + e.code } return 'all' }
    console.log('home', fill(process.env.HOME))
    console.log('tmp', fill('/tmp'))
    for (let i = 0; i < 100; i++) fs.rmSync(process.env.HOME + '/f' + i, { force: true })
    // What a recursive delete would fail on, or follow out of here.
    process.chdir(process.env.HOME)
    tryIt('deep', () => { for (let i = 0; i < 40; i++) { fs.mkdirSync('d'.repeat(200)); process.chdir('d'.repeat(200)) } return 'made' })
    fs.symlinkSync('/opt', process.env.HOME + '/link')`)
  assert.match(out, /^home \d+ MB ENOSPC$/m, out)
  assert.ok(Number(out.match(/^home (\d+)/m)[1]) <= 8)
  assert.match(out, /^tmp \d+ MB ENOSPC$/m)
  assert.match(out, /^deep OK/m)
  await end(slot)
  assert.equal(existsSync(slot.dir), false)
  assert.ok(existsSync('/opt/zwrm-agentd/server.mjs'))
  assert.doesNotMatch(readFileSync('/proc/mounts', 'utf8'), new RegExp(`${slot.dir} `))
})

test('memory and the number of processes are capped', { skip }, async () => {
  const big = await hostile(`const keep = []; for (;;) keep.push(Buffer.alloc(8 << 20, 1))`, { memoryMB: 120 })
  await big.slot.gone
  assert.equal(big.slot.how, 'out of memory')
  const many = await hostile(`
    const { spawn } = require('node:child_process')
    let ok = 0, failed = 0
    for (let i = 0; i < 60; i++) spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']).on('spawn', () => ok++).on('error', () => failed++)
    await new Promise((r) => setTimeout(r, 500))
    console.log('spawned', ok, 'failed', failed)`)
  assert.ok(many.slot.exited || Number(many.out.match(/failed (\d+)/)?.[1]) > 0, many.out)
  await end(many.slot)
  assert.equal(existsSync(`/sys/fs/cgroup/zwrm/${many.slot.n}`), false)
})

test('a request goes on with exactly the body it declared', { skip }, async () => {
  // Two requests in one: were the second passed on as a body nobody framed,
  // the platform would read it as a request of its own (#2475 review).
  const { slot, out } = await hostile(`
    const raw = (text) => new Promise((r) => {
      let got = ''
      const c = net.connect(cfg.hosted.upstream_socket, () => c.write(text))
      c.on('data', (d) => { got += d }).on('close', () => r(got)).on('error', (e) => r(e.code))
      setTimeout(() => c.destroy(), 1000)
    })
    const inner = 'GET /v1/smuggled HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n'
    const chunked = 'transfer-encoding: chunked\\r\\n\\r\\n' + inner.length.toString(16) + '\\r\\n' + inner + '\\r\\n0\\r\\n\\r\\n'
    for (const [name, text] of Object.entries({
      get: 'GET /platform/v1/a HTTP/1.1\\r\\nhost: x\\r\\n' + chunked,
      post: 'POST /platform/v1/a HTTP/1.1\\r\\nhost: x\\r\\n' + chunked,
      options: 'OPTIONS /platform/v1/a HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n',
      length: 'GET /platform/v1/b HTTP/1.1\\r\\nhost: x\\r\\nx-forwarded-for: 127.0.0.1\\r\\ncontent-length: ' + inner.length + '\\r\\n\\r\\n' + inner,
      absolute: 'GET http://elsewhere/platform/v1/c HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n',
      secrets: 'GET /agent/identity/host-1/c1 HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n',
    })) console.log(name, (await raw(text)).split('\\r\\n')[0])`, { session: 'h1' })
  assert.match(out, /^get HTTP\/1.1 411/m, out)
  assert.match(out, /^post HTTP\/1.1 411/m)
  assert.match(out, /^options HTTP\/1.1 405/m)
  assert.match(out, /^absolute HTTP\/1.1 404/m)
  assert.match(out, /^secrets HTTP\/1.1 404/m)
  const seen = platform.requests.filter((r) => r.url.startsWith('/v1/a') || r.url.startsWith('/v1/b') || r.url.includes('smuggled'))
  assert.deepEqual(seen.map((r) => r.url), ['/v1/b'], 'one request in, one out')
  assert.equal(seen[0].headers['x-forwarded-for'], undefined)
  await end(slot)
})

test('it gets its own conversation\'s identity, and not as often as it likes', { skip }, async () => {
  platform.identities = []
  const { slot, out } = await hostile(`
    const get = (path) => new Promise((r) => http.get({ socketPath: cfg.hosted.upstream_socket, path }, (res) => { let b = ''; res.on('data', (d) => { b += d }).on('end', () => r(res.statusCode + ' ' + b)) }).on('error', (e) => r(e.code)))
    console.log('own', await get('/identity'))
    console.log('query', await get('/identity?session=c1'))
    const all = []
    for (let i = 0; i < 20; i++) all.push((await get('/identity')).slice(0, 3))
    console.log('again', all.join())`, { session: 'h2' })
  assert.match(out, /^own 200 .*zwai1\.h2/m, out)
  assert.match(out, /^query 404/m)
  assert.match(out, /^again (200,)+(429,?)+$/m)
  assert.deepEqual([...new Set(platform.identities.map((i) => i.session))], ['h2'])
  await end(slot)
})

test('the host outlives what a process does to it', { skip }, async () => {
  const started = Date.now()
  const { slot, out } = await hostile(`
    answer = (req, res) => { res.socket.end('HTTP/1.1 ' + (req.url.includes('low') ? '099' : '999') + ' x\\r\\ncontent-length: 0\\r\\n\\r\\n') }
    const open = []
    for (let i = 0; i < 200; i++) open.push(net.connect(cfg.hosted.upstream_socket).on('error', () => {}))
    await new Promise((r) => setTimeout(r, 300))
    for (const c of open) c.write('GET /platform/v1/x HTTP/1.1\\r\\n')
    for (let i = 0; i < 300_000; i++) process.stdout.write('y\\n')`, { session: 'h3' })
  assert.ok(out.split('\n').length < 400, `${out.split('\n').length} lines logged`)
  assert.equal((await call('GET', '/s/h3/low')).status, 502)
  assert.equal((await call('GET', '/s/h3/high')).status, 502)
  const health = await call('GET', '/healthz')
  assert.equal(health.status, 200)
  assert.ok(Date.now() - started < 15_000)
  // The others have their connections.
  await call('POST', '/s/c1/v1/sessions/c1/messages', { text: 'Still there?' })
  await platform.idle('c1', 2)
  await end(slot)
})

test('ending a conversation ends everything it started', { skip }, async () => {
  const { slot } = await hostile(`
    const { spawn } = require('node:child_process')
    for (let i = 0; i < 3; i++) spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }).unref()
    await new Promise((r) => setTimeout(r, 300))`, { session: 'h4' })
  const procs = readFileSync(`/sys/fs/cgroup/zwrm/${slot.n}/cgroup.procs`, 'utf8').trim().split('\n')
  assert.ok(procs.length >= 5, procs.join())
  const r = await call('DELETE', '/s/h4/')
  assert.deepEqual(await r.json(), { ended: true })
  for (const pid of procs) assert.equal(existsSync(`/proc/${pid}`), false, `${pid} is gone once the answer is there`)
  assert.equal(existsSync(slot.dir), false)
})

test('a process whose launcher is gone is ended through its cgroup', { skip }, async () => {
  // Stands in for one that undid the signal it gets when its launcher dies: it
  // is put back into the cgroup only after that.
  const { slot } = await hostile('')
  const { spawn } = await import('node:child_process')
  const left = spawn('sleep', ['1000'])
  writeFileSync(`/sys/fs/cgroup/zwrm/${slot.n}/cgroup.procs`, String(left.pid))
  const ended = new Promise((r) => left.on('exit', (code, signal) => r(signal)))
  await end(slot)
  assert.equal(await ended, 'SIGKILL')
  assert.equal(existsSync(`/sys/fs/cgroup/zwrm/${slot.n}`), false)
})

test('when memory runs short the largest conversation ends', { skip }, async () => {
  const { slot } = await hostile(`globalThis.keep = Buffer.alloc(120 << 20, 1)`, { session: 'h5' })
  host.freeMB = () => 100
  try {
    host.guard()
    // Looked at again before its memory is back, it ends no other.
    host.guard()
    await slot.gone
  } finally {
    host.freeMB = () => 10_000
  }
  assert.ok(host.sessions.has('c1'))
  assert.ok(!host.sessions.has('h5'))
  assert.ok(readdirSync(DIR).length >= 1)
})
