// A session host at its limit (#2474): as many conversations as it takes, all
// in the middle of something, against a stand-in platform whose model takes as
// long as a real one. It prints what a conversation waits for before the model
// is asked, and what it needs of memory, and fails when the host lost one or a
// process outgrew what the host plans with.
//
// It runs in the session host's image (scripts/test-session-host.sh). The host
// has two CPUs to itself, where the machine has some left for the platform and
// what drives it, and of the memory only the host's own counts.
//
// Run by hand it is for trying this script: four conversations, LOAD_CONVERSATIONS
// for another number, without the confinement and the memory.

import { execFileSync, fork } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { confined, PLANNED_MB, prepareDirectories, SessionHost, unconfined } from '../session-host.mjs'
import { FakePlatform } from './fake-platform.mjs'

const shut = !!process.env.SESSION_HOST_CONFINED_TEST
const CGROUP = '/sys/fs/cgroup'
// What a guest of memory_mb = 4096 sees, and what its system takes of it.
const VM_MB = 3950
const SYSTEM_MB = 100
// What the host has for itself: the first two of at least four CPUs.
const own = shut && availableParallelism() >= 4
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// usedMB is what a cgroup can't give back: no page cache.
function usedMB(dir) {
  const stat = readFileSync(`${dir}/memory.stat`, 'utf8')
  return ['anon', 'kernel', 'shmem', 'sock'].reduce((sum, key) => sum + Number(stat.match(new RegExp(`^${key} (\\d+)`, 'm'))?.[1] || 0), 0) / (1 << 20)
}

// anonMB is a process's own memory.
const anonMB = (pid) => Number(readFileSync(`/proc/${pid}/status`, 'utf8').match(/^RssAnon:\s+(\d+)/m)[1]) / 1024
// cpuSeconds is what the host and its processes have used so far.
function cpuSeconds(pid) {
  const [user, system] = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ').slice(11, 13)
  const processes = shut ? Number(readFileSync(`${CGROUP}/zwrm/cpu.stat`, 'utf8').match(/^usage_usec (\d+)/m)[1]) / 1e6 : 0
  return (Number(user) + Number(system)) / 100 + processes
}
// freeMB is what a VM with nothing but this supervisor and its processes would
// have left.
const freeMB = () => VM_MB - SYSTEM_MB - anonMB(process.pid) - usedMB(`${CGROUP}/zwrm`)

if (process.send) {
  const { platform } = JSON.parse(process.env.LOAD_HOST)
  const config = { token: 't', platform_url: platform, metadata_url: platform, machine_id: 'host-1', idle_seconds: 300, wait_seconds: 300 }
  const dir = shut ? '/run/zwrm-sessions' : mkdtempSync(join(tmpdir(), 'zsl-'))
  if (shut) prepareDirectories(dir)
  const host = new SessionHost(config, {
    dir, jail: shut ? confined(config) : unconfined(), totalMB: VM_MB, freeMB: shut ? freeMB : () => 10_000,
  })
  const port = await host.listen(0, '127.0.0.1')
  // Told to end, or whoever started it is gone.
  const end = async () => {
    await host.close()
    if (!shut) rmSync(dir, { recursive: true, force: true })
    process.exit(0)
  }
  process.once('message', end)
  process.once('disconnect', end)
  process.send({ port, max: host.max, spare: host.spare })
} else {
  await main()
}

async function main() {
  const platform = await new FakePlatform().start()
  platform.wordMs = 25
  platform.tools[0].name = 'search_knowledge'
  platform.toolResult = () => [{ type: 'text', text: 'The office is open on weekdays from 8 to 12. '.repeat(150) }]
  const asked = new Map() // session -> what waits for its next model request
  platform.reply = async (body, session) => {
    asked.get(session)?.()
    asked.delete(session)
    await sleep(1200) // a model's time to its first token
    const last = body.messages.at(-1)
    if (last.role === 'user' && body.messages.filter((m) => m.role === 'user').length === 1) return { tool: 'mcp__zwrm__search_knowledge', args: { q: 'opening hours' } }
    return 'The office is open on weekdays from eight to twelve. '.repeat(12)
  }

  const onItsOwn = own ? { execPath: 'taskset', execArgv: ['-c', '0,1', process.execPath] } : {}
  const child = fork(new URL(import.meta.url).pathname, { ...onItsOwn, env: { ...process.env, LOAD_HOST: JSON.stringify({ platform: platform.url }) }, stdio: ['ignore', 2, 2, 'ipc'] })
  if (own) execFileSync('taskset', ['-a', '-c', '-p', `2-${availableParallelism() - 1}`, String(process.pid)], { stdio: 'ignore' })
  const { port, max, spare } = await new Promise((resolve, reject) => {
    child.once('message', resolve)
    child.once('exit', (code) => reject(new Error(`the host ended: ${code}`)))
  })
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: 'Bearer t' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const answer = await res.json().catch(() => null)
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(answer)}`)
    return answer
  }
  const status = () => call('GET', '/healthz')
  // memory is what each process uses, the largest first.
  const memory = () => (shut ? readdirSync(`${CGROUP}/zwrm`, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => {
    try {
      return Math.round(usedMB(`${CGROUP}/zwrm/${d.name}`))
    } catch { return 0 } // it just ended
  }).sort((a, b) => b - a) : [])
  const until = async (what, check) => {
    for (const deadline = Date.now() + 60_000; !await check(); await sleep(100)) if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
  }

  // say sends a message and returns the milliseconds until the model is asked,
  // starting the conversation's process first when there is none, as the
  // control plane does.
  const say = async (session, { fresh = false, text = 'When is the office open, and what do I need to bring?' } = {}) => {
    const from = performance.now()
    const reached = new Promise((resolve, reject) => {
      const late = setTimeout(() => reject(new Error(`${session}: the model was never asked`)), 60_000)
      asked.set(session, () => { clearTimeout(late); resolve(performance.now() - from) })
    })
    reached.catch(() => {})
    if (fresh) await call('POST', `/s/${session}/v1/sessions`, platform.spec(session, { append_system_prompt: 'You answer questions about the town. '.repeat(250) }))
    await call('POST', `/s/${session}/v1/sessions/${session}/messages`, { text })
    return reached
  }

  const count = Number(process.env.LOAD_CONVERSATIONS) || (shut ? max : 4)
  const firsts = []
  const followUps = []
  let full = false // all of them run, and what is measured counts
  let over = false
  await until('the spare processes', async () => (await status()).spare === spare)

  // answered waits until a session is through with its n-th message, and fails
  // when that ended in an error.
  const answered = async (session, n) => {
    const told = () => `${JSON.stringify((platform.events.get(session) || []).slice(-6))}\n${JSON.stringify(platform.requests.filter((q) => q.headers.authorization === `Bearer zwai1.${session}`).slice(-6).map((q) => `${q.method} ${q.url}`))}`
    await platform.wait(`answer ${n} of ${session}`, () => platform.of(session, 'sdk.result').length >= n && platform.of(session, 'session.status').at(-1)?.payload.state === 'idle', 60_000)
      .catch(async (err) => { throw new Error(`${err.message}: ${JSON.stringify(await status())}, MB ${memory()}\n${told()}`) })
    const result = platform.of(session, 'sdk.result').at(-1).payload
    if (result.is_error || !/weekdays/.test(result.result)) throw new Error(`${session}: answer ${n} went wrong: ${JSON.stringify(result)}`)
  }

  // One more every second, each going on with a message every few seconds
  // until all of them are there and some time has passed.
  const conversations = []
  for (let i = 0; i < count; i++) {
    conversations.push((async () => {
      const session = `steady-${i}`
      firsts.push(await say(session, { fresh: true }))
      for (let turn = 1; ; turn++) {
        await answered(session, turn)
        if (over) return
        await sleep(2000 + Math.random() * 4000)
        const counts = full
        const waited = await say(session)
        if (counts) followUps.push(waited)
      }
    })())
    conversations.at(-1).catch(() => {})
    await sleep(1000)
  }
  full = true
  const from = [performance.now(), cpuSeconds(child.pid)]
  await sleep(shut ? 30_000 : 15_000)
  const cpus = (cpuSeconds(child.pid) - from[1]) / ((performance.now() - from[0]) / 1000)
  const at = await status()
  // The smallest are the processes that wait for a conversation.
  const used = memory().slice(0, count)
  const average = used.reduce((a, b) => a + b, 0) / (used.length || 1)
  const supervisorMB = anonMB(child.pid)
  over = true
  await Promise.all(conversations)
  if (at.live !== count) throw new Error(`${at.live} conversations run, not ${count}`)
  if (new Set(platform.toolCalls.map((c) => c.session)).size !== count) throw new Error('not every conversation used its tool')

  // Many at once, more than there are processes waiting for them.
  for (let i = 0; i < count; i++) await call('DELETE', `/s/steady-${i}/`)
  await until('the spare processes', async () => (await status()).spare === spare)
  const burst = await Promise.all(Array.from({ length: Math.min(15, count) }, async (_, i) => {
    const waited = await say(`burst-${i}`, { fresh: true })
    await answered(`burst-${i}`, 1)
    return waited
  }))

  child.removeAllListeners('exit')
  const ended = new Promise((r) => child.once('exit', r))
  child.send('stop')
  await ended
  await platform.stop()

  const of = (values, p) => values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]
  const ms = (values) => `${Math.round(of(values, 0.5))} ms | ${Math.round(of(values, 0.95))} ms | ${Math.round(of(values, 1))} ms`
  const report = [
    `### A session host with ${count} conversations at once`,
    '',
    'From a message reaching the host to the first request to the model:',
    '',
    '| | Times | Median | 95 % | Slowest |',
    '|---|---|---|---|---|',
    `| New conversation, one more each second | ${firsts.length} | ${ms(firsts)} |`,
    `| Next message | ${followUps.length} | ${ms(followUps)} |`,
    `| ${burst.length} new ones in the same moment, on a host without any | ${burst.length} | ${ms(burst)} |`,
    '',
    used.length ? `Memory: ${Math.round(average)} MB a conversation on average, ${used[0]} MB the largest; ${Math.round(supervisorMB)} MB the supervisor; ${Math.round(at.free_mb)} of ${VM_MB} MB free. CPU: ${cpus.toFixed(2)} of ${own ? 'its own 2' : 'the 2 it shares with the rest of this test'} while they talk.` : '',
  ]
  console.log(report.join('\n'))

  if (average > PLANNED_MB) throw new Error(`a conversation needs ${Math.round(average)} MB, and the host plans with ${PLANNED_MB}`)
  // The median, about 0.3 s on most of CI's machines and 0.5 s on a slow one.
  // The slowest vary too much to judge: where a start takes as long as the next
  // one is away, the last ones wait for each other, 10 s and more.
  if (of(firsts, 0.5) > 1000) throw new Error('a new conversation waits too long')
}
