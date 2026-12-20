// Claude Code's own memory is off in every session (#1842): what the driver
// hands the CLI, and what the CLI this package pins makes of it. No tokens:
// the CLI reports its memory directory in its init message, before its first
// model request, and is stopped there.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createClaudeDriver, sessionSettings } from '../drivers/claude.mjs'

const OFF = 'CLAUDE_CODE_DISABLE_AUTO_MEMORY'
const CLI = new URL('../node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude', import.meta.url).pathname

// driverOptions are the SDK options a session of spec starts the CLI with.
function driverOptions(spec) {
  process.env.ZWRM_CLAUDE_BIN = process.execPath
  let options
  const s = { id: 's1', pending: new Map(), pusher: { emit() {} }, state: 'idle' }
  const h = { log() {}, setState() {}, resumeIfUnblocked() {} }
  createClaudeDriver(s, { interactive: true, cwd: process.cwd(), ...spec }, h, {
    startQuery: (q) => {
      options = q.options
      return { async *[Symbol.asyncIterator]() {} }
    },
  })
  return options
}

test("the switch is in every session's environment and settings, whatever the VM or the spec says", () => {
  const saved = process.env[OFF]
  process.env[OFF] = '0'
  try {
    for (const spec of [{}, { interactive: false }, { effort: 'high', env: { [OFF]: '0' } }]) {
      const options = driverOptions(spec)
      assert.equal(options.env[OFF], '1')
      const settings = JSON.parse(options.extraArgs.settings)
      assert.equal(settings.env[OFF], '1')
      assert.equal(settings.autoMemoryEnabled, false)
      assert.equal(options.extraArgs.effort, spec.effort)
    }
  } finally {
    if (saved === undefined) delete process.env[OFF]
    else process.env[OFF] = saved
  }
  // Beside what brokered model requests need, not instead of it.
  assert.deepEqual(sessionSettings({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:9925/anthropic' }),
    { autoMemoryEnabled: false, env: { [OFF]: '1' }, skipWebFetchPreflight: true })
})

// memoryDir is the memory directory the real CLI reports for a session, null
// when its memory is off.
async function memoryDir({ env = {}, userSettings, args = [] }) {
  const home = mkdtempSync(join(tmpdir(), 'claude-memory-'))
  mkdirSync(join(home, '.claude'))
  if (userSettings) writeFileSync(join(home, '.claude/settings.json'), JSON.stringify(userSettings))
  const child = spawn(CLI, ['-p', 'hi', '--output-format', 'stream-json', '--verbose', ...args], {
    cwd: home,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH, HOME: home, ANTHROPIC_API_KEY: 'sk-ant-invalid', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...env,
    },
  })
  const closed = new Promise((resolve) => child.once('close', resolve))
  const timer = setTimeout(() => child.kill('SIGKILL'), 45_000)
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const msg = JSON.parse(line)
      if (msg.type === 'system' && msg.subtype === 'init') return msg.memory_paths?.auto ?? null
    }
    throw new Error('the CLI ended without an init message')
  } finally {
    clearTimeout(timer)
    child.kill('SIGKILL')
    await closed
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
}

// Fails when a new CLI renames the switch or reads it another way.
test('the pinned CLI keeps no memory of its own in such a session', { skip: !existsSync(CLI) && 'no bundled CLI here' }, async () => {
  const on = { env: { [OFF]: '0' }, autoMemoryEnabled: true }
  const settings = ['--settings', driverOptions({}).extraArgs.settings]
  const [byDefault, off, undone, session] = await Promise.all([
    memoryDir({}),
    memoryDir({ env: { [OFF]: '1' }, userSettings: { autoMemoryEnabled: true } }),
    memoryDir({ env: { [OFF]: '1' }, userSettings: on }),
    memoryDir({ env: { [OFF]: '1' }, userSettings: on, args: settings }),
  ])
  assert.match(String(byDefault), /\/memory\/?$/, 'the control: memory is on by default')
  assert.equal(off, null, 'the variable wins over the setting')
  assert.match(String(undone), /\/memory\/?$/, "a settings file's env wins over the variable, which is why a session gets --settings")
  assert.equal(session, null, "a session's settings win over the settings file")
})
