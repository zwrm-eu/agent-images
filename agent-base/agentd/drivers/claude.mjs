// Claude harness driver (#1063): the Claude Agent SDK half of a session,
// extracted verbatim from server.mjs. Behavior is intentionally identical to
// the pre-driver daemon — event names, payload shapes, error classification,
// and the #913 turn-ledger idle derivation all carry over unchanged.

import { accessSync, openSync, readSync, closeSync, constants as fsConstants } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { applyTaskMessage, clearTaskLedger, countBackgroundTasks, createTaskLedger } from './claude-tasks.mjs'
import { createTodoTracker } from './todos.mjs'
import { asksQuestions, claudeQuestionDecision, claudeQuestionInput } from './questions.mjs'
import { permissionDecisionPayload, contextUsagePayload, contextTokensFromUsage } from '../event-payloads.mjs'
import { commandPrompt, normalizeCommandList, resolveCommand, pendingWithTimeout } from '../session-control.mjs'
import {
  SLEEP,
  SLEEP_UNTIL,
  WAIT_FOR_TASK,
  SLEEP_DESCRIPTION,
  SLEEP_UNTIL_DESCRIPTION,
  WAIT_FOR_TASK_DESCRIPTION,
  TASK_ID_PATTERN,
  runSleep,
  runSleepUntil,
  runWaitForTask,
  mapOutcome,
  platformToolNames,
  MEMORY_READS,
} from './run-tools.mjs'

// The claude names of the platform tools: the in-process server is mounted
// as 'platform', and the CP refuses connectors slugged so.
const PLATFORM_PREFIX = 'mcp__platform__'

// A compaction is one model call over the whole context (#1553); generous
// so a long transcript on a slow model completes, bounded so a CLI that
// never answers does not hold the session's reservation forever.
const COMPACT_TIMEOUT_MS = 5 * 60_000
// The CLI reports a compaction's end as a status message right after its
// boundary; a boundary with no status behind it still counts after this.
const COMPACT_STATUS_GRACE_MS = 2_000
// How long a finished manual compaction waits for the CLI's result for the
// local command, so it is consumed here rather than landing on the timeline
// as a turn of its own (whether the CLI sends one is not promised).
const COMPACT_RESULT_GRACE_MS = 5_000
// A background task that settles while the session is idle usually wakes the
// CLI: it hands the task's notification to the model as a turn of its own
// (#1613), whose init followed the settle by about 80 ms in the trace. The
// drain re-emit waits this long for that init, so a run is not completed and
// its VM released just as the turn starts. Well inside the reaper's 30 s
// idle backstop.
const DRAIN_REEMIT_GRACE_MS = 5_000

// Tools whose ask a person answers in every mode (#1950): a question, and
// the plan the model asks to go ahead with.
const PERSON_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])

// The CLI's own web tools. WebSearch runs on Anthropic's servers, where the
// VM's network policy doesn't reach; WebFetch reads pages from the VM.
export const CLAUDE_WEB_TOOLS = Object.freeze(['WebSearch', 'WebFetch'])

// claudeDisallowedTools is what a session's CLI is never offered: a bare
// name in disallowedTools removes the tool from the model's context
// entirely, in every permission mode.
//
// AskUserQuestion blocks on a human answer; an unattended run has none —
// and at SDK 0.3.201 it auto-resolves with EMPTY answers (claude-code
// #30983), so the model would continue on fabricated certainty.
// Interactive sessions keep it: it surfaces through the permission flow,
// which carries answers via updated_input. A delegate's run (#1912) keeps
// it: the agent that asked answers.
//
// The web tools go where the agent's internet access is off (spec.web_off,
// set by the control plane from the agent's effective network policy).
export function claudeDisallowedTools(spec) {
  return [
    ...(asksQuestions(spec) ? [] : ['AskUserQuestion']),
    ...(spec?.web_off ? CLAUDE_WEB_TOOLS : []),
  ]
}

const CLOSED = Symbol('closed')

// Feeds the SDK's AsyncIterable prompt: HTTP message posts push, the input
// generator awaits. Closing ends the SDK session after the current turn.
class PromiseQueue {
  constructor() {
    this.items = []
    this.waiters = []
    this.closed = false
  }
  push(item) {
    if (this.closed) return false
    const w = this.waiters.shift()
    if (w) w(item)
    else this.items.push(item)
    return true
  }
  close() {
    this.closed = true
    for (const w of this.waiters.splice(0)) w(CLOSED)
  }
  next() {
    if (this.items.length > 0) return Promise.resolve(this.items.shift())
    if (this.closed) return Promise.resolve(CLOSED)
    return new Promise((resolve) => this.waiters.push(resolve))
  }
}

// resolveClaudeExecutable picks the claude CLI binary for SDK sessions
// (#1347). The workspace's native install (~/.local/bin/claude — on the
// volume, self-updating) is the SAME binary interactive logins run: one
// installation, floating, so a CLI release never needs an image generation.
// The SDK's own bundled copies are pruned at image build and must not be
// relied on. ZWRM_CLAUDE_BIN is the ops escape hatch if an upstream CLI
// release ever breaks the SDK wire — point sessions at a known-good binary
// without a rebuild. The throw propagates to the session-create caller (same
// contract as SDK option validation); the daemon's seed gate has cleared by
// the time a harness spawns, so a missing launcher means a genuinely broken
// volume, not an in-progress seed.
//
// The launcher lives under the AGENT ACCOUNT's home (the native install is
// always seeded at /home/agent/.local/bin/claude), so resolution uses the
// passwd home from userInfo(), NOT $HOME — agent secrets may legitimately
// define a HOME variable, and the boot profile exports it into this process
// before any session starts (#1347 review). ZWRM_CLAUDE_BIN remains the only
// env-driven override, and it is explicit.
export function accountHome() {
  try {
    const h = userInfo().homedir
    if (h) return h
  } catch {
    // no passwd entry for the daemon's uid — fall through
  }
  return '/home/agent'
}

export function resolveClaudeExecutable(env = process.env, home = accountHome()) {
  const p = env.ZWRM_CLAUDE_BIN || join(home, '.local', 'bin', 'claude')
  try {
    accessSync(p, fsConstants.X_OK)
  } catch {
    throw new Error(
      `claude executable not found or not executable at ${p} — ` +
        `the workspace's native claude install is missing or broken ` +
        `(set ZWRM_CLAUDE_BIN to point at an alternative binary)`,
    )
  }
  return p
}

// CLAUDE_SESSION_ENV holds Claude Code settings every harness session gets,
// read from the 2.1.289 CLI. They are defaults: the VM environment (agent and
// org secrets) and the session spec still override them.
export const CLAUDE_SESSION_ENV = Object.freeze({
  // Todo ledger (#1698). Current models get no todo tool at all unless
  // CLAUDE_CODE_ENABLE_TODO_TOOLS opts in, and the opt-in offers the
  // TaskCreate/TaskUpdate tools unless CLAUDE_CODE_ENABLE_TASKS is off.
  // TodoWrite is the tool the ledger (todos.mjs) reads.
  CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
  CLAUDE_CODE_ENABLE_TASKS: '0',
  // Background shells (#1702). A run_in_background command is stopped at its
  // `timeout`: 30 minutes by default, at most max(2 h, BASH_MAX_TIMEOUT_MS).
  // Raising the ceiling to 24 h lets an agent keep a dev server or long job
  // alive by asking for it; the Bash tool's description tells the model the
  // default and the maximum. The foreground default (2 minutes) is unchanged.
  // The background-task count derives its TTL from this (levelTaskTtlMs in
  // claude-tasks.mjs), so a secret raising it keeps longer shells counted.
  BASH_MAX_TIMEOUT_MS: String(24 * 60 * 60 * 1000),
})

// CLAUDE_MEMORY_OFF switches Claude Code's own memory off (#1842): the
// platform's memories are the only ones an agent keeps. No default like the
// ones above: nothing in the VM's environment or the session's spec changes
// it. Claude Code reads a settings file's "env" over its environment, so the
// session's --settings, which win over the user's and the project's files,
// carry it too. The image's managed settings do the same for a claude started
// any other way.
export const CLAUDE_MEMORY_OFF = Object.freeze({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' })

// A session's model requests go through the platform when the daemon's own
// environment points ANTHROPIC_BASE_URL at agentd's broker (#2169: the
// control plane sets it at boot for an organization that hides personal data
// from model providers, and Anthropic's own host is closed to the VM). The
// daemon's environment decides, never a session's: what a session asks for
// in its own env can't take it off the route.
function modelRequestsBrokered(daemonEnv) {
  return /^http:\/\/127\.0\.0\.1:\d+\/anthropic\/?$/.test(String(daemonEnv?.ANTHROPIC_BASE_URL || ''))
}

// brokeredModelSettings are the Claude Code settings such a session gets.
// WebFetch asks api.anthropic.com about a domain before every fetch and
// refuses the fetch when it can't; that check is switched off, or the tool
// would stop working. Null when the harness talks to Anthropic itself.
export function brokeredModelSettings(daemonEnv = process.env) {
  return modelRequestsBrokered(daemonEnv) ? { skipWebFetchPreflight: true } : null
}

// sessionSettings are the --settings every session's harness gets.
export function sessionSettings(daemonEnv = process.env) {
  return { autoMemoryEnabled: false, env: { ...CLAUDE_MEMORY_OFF }, ...brokeredModelSettings(daemonEnv) }
}

// OFF_ROUTE_ENV names what would take such a session's model requests
// somewhere the platform doesn't carry them: another cloud's endpoint for
// the same models, another base URL, headers of the org's choosing. The
// control plane keeps them out of the VM's environment and out of the
// secrets it serves (state.PseudonymizedEnvOmits, the same rule); this is
// the same once more for whatever reached the daemon's own environment
// another way, a custom image's ENV among them, and for a session's own env.
const OFF_ROUTE_ENV = new Set([
  'ANTHROPIC_UNIX_SOCKET', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_FOUNDRY_RESOURCE',
  'CLAUDE_CODE_API_BASE_URL', 'CLAUDE_CODE_CUSTOM_OAUTH_URL',
  'CLAUDE_CODE_HOST_AUTH_ENV_VAR', 'CLAUDE_CODE_HOST_CREDS_FILE',
  'CLAUDE_CODE_RUNNER_MODEL_SOCKET',
  '_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL',
])
function offRoute(name) {
  return OFF_ROUTE_ENV.has(name) || name.startsWith('CLAUDE_CODE_USE_') ||
    (name.startsWith('ANTHROPIC_') && name.endsWith('_BASE_URL'))
}

// withLoopbackUnproxied adds this machine to a no-proxy list. Claude Code
// sends its API requests through HTTPS_PROXY or HTTP_PROXY whatever host
// they go to, the broker on 127.0.0.1 included, unless the list names it:
// with an org's proxy set, the requests would otherwise leave for the proxy
// unread by the platform (state.PseudonymizedBootEnv, the same rule).
function withLoopbackUnproxied(list) {
  const names = String(list || '').split(/[,\s]+/).filter(Boolean)
  for (const name of ['127.0.0.1', 'localhost']) if (!names.includes(name)) names.push(name)
  return names.join(',')
}

// brokeredModelEnv is the environment such a session's harness starts with:
// env without what would take it off the route, with the daemon's own base
// URL whatever the session named, the broker never reached through a proxy,
// and with Claude Code's mark that the host chooses the provider, which
// makes it leave provider and base URL settings out of the settings files it
// reads (a repository or the agent itself can write those, and they
// otherwise win over the environment). env itself when the harness talks to
// Anthropic directly.
//
// Under the mark Claude Code also keeps its own credentials out of the
// commands it runs: a `claude` or a script the agent starts from the Bash
// tool finds no ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN there.
export function brokeredModelEnv(env, daemonEnv = process.env) {
  if (!modelRequestsBrokered(daemonEnv)) return env
  const out = {}
  for (const [name, value] of Object.entries(env)) if (!offRoute(name)) out[name] = value
  out.ANTHROPIC_BASE_URL = daemonEnv.ANTHROPIC_BASE_URL
  out.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1'
  const unproxied = withLoopbackUnproxied([out.NO_PROXY, out.no_proxy].filter(Boolean).join(','))
  out.NO_PROXY = unproxied
  out.no_proxy = unproxied
  return out
}

// classifyRunError turns a raw SDK/child-process death into a human-readable
// cause the operator can act on (#793), keeping the raw string as `detail`.
// The Agent SDK surfaces the claude subprocess dying as
// "...terminated by signal SIGKILL" or a non-zero exit — opaque to a user
// staring at a failed run. A SIGKILL that this daemon lives to report is
// overwhelmingly a GUEST out-of-memory kill of the workload: a VM teardown
// would take the daemon down too (no event), and the platform's own stop
// paths (interrupt/end) never SIGKILL the child. dmesg/kmsg confirmation
// strengthens the detail but the heuristic stands without it.
export function classifyRunError(err) {
  // Full stack (incl. frames/paths) drives the pattern match, but the
  // user-facing fallback message uses the SHORT message — a stack trace must
  // never render verbatim in the operator's timeline (#793 review).
  const raw = String(err?.stack || err?.message || err)
  const shortMsg = String(err?.message || err)
  if (/SIGKILL|signal\s*9\b/i.test(raw)) {
    const oom = readOOMEvidence()
    return {
      cause: 'oom',
      message: 'The agent ran out of memory and was killed. Retry with a larger VM size.',
      detail: oom ? `${raw}\n${oom}` : raw,
    }
  }
  const sig = raw.match(/terminated by signal (\w+)/i)
  if (sig) {
    return {
      cause: 'crashed',
      message: `The agent process was terminated (${sig[1]}). See the session timeline for its last action.`,
      detail: raw,
    }
  }
  // The CLI's text for a turn that ended without a usable reply: aborted, or
  // finished on a message it doesn't count as one. When the CLI then exits
  // non-zero, the SDK throws this result text in place of the exit error, even
  // a signal's, so what ended the session can't be told from here. Any errors
  // the CLI adds after the marker do say something, so they stay.
  const diagnostic = shortMsg.match(/^Claude Code returned an error result: \[ede_diagnostic\][^;]*(?:; ([\s\S]*))?$/)
  if (diagnostic) {
    return {
      cause: 'crashed',
      message: `The agent's session ended unexpectedly. ${diagnostic[1] || 'See the session timeline for its last action.'}`,
      detail: raw,
    }
  }
  const exit = raw.match(/exit(?:ed)?(?:\s*(?:code|status))?\s+(\d+)/i)
  if (exit && exit[1] !== '0') {
    return {
      cause: 'crashed',
      message: `The agent process crashed (exit ${exit[1]}). See the session timeline for its last action.`,
      detail: raw,
    }
  }
  return { cause: 'error', message: shortMsg, detail: raw }
}

// readOOMEvidence best-effort scrapes the guest kernel log for the most recent
// oom-killer record, to enrich an OOM error's detail. Non-root reads of
// /dev/kmsg are often permitted in the guest; any failure just yields null (the
// SIGKILL heuristic already classifies OOM).
function readOOMEvidence() {
  try {
    // O_NONBLOCK is essential: a blocking read of /dev/kmsg parks waiting for
    // the NEXT kernel message once the ring buffer drains, which would hang
    // the error emission (and the runLoop catch) forever. With it, the read
    // that reaches the end throws EAGAIN and the scan stops.
    const fd = openSync('/dev/kmsg', fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
    try {
      const buf = Buffer.alloc(1 << 16)
      const lines = []
      // /dev/kmsg yields one record per read; a short bounded scan is enough.
      for (let i = 0; i < 2000; i++) {
        let n
        try {
          n = readSync(fd, buf, 0, buf.length, null)
        } catch {
          break // EAGAIN at the end of the ring buffer, or EPIPE on overrun
        }
        if (!n) break
        const line = buf.toString('utf8', 0, n)
        if (/Out of memory|oom-kill|Killed process/i.test(line)) lines.push(line.trim())
      }
      return lines.length ? lines.slice(-3).join('\n') : null
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

// buildPlatformServer exposes the in-process platform tools (#803) to the SDK
// session. These are lifecycle-coupled (they block the turn and survive a VM
// snapshot), which is exactly why they live here and not on the MCP gateway.
// names is the shared spec gate (platformToolNames): the sleep tools on
// unattended runs only — an interactive session (spec.interactive) has a
// live consumer on the event stream, replies are delivered directly and
// sleeping would park the VM mid-conversation — and wait_for_task (#1911)
// on either when spec.task_waits. A session with none gets no platform
// server at all.
function buildPlatformServer(s, h, names) {
  const all = {
    [SLEEP]: () => tool(
      SLEEP,
      SLEEP_DESCRIPTION(h.MAX_SLEEP_SECONDS),
      { seconds: z.number().int().min(1).max(h.MAX_SLEEP_SECONDS).describe('How long to sleep, in seconds') },
      ({ seconds }) => claudeOutcome(h, runSleep(s, h, { seconds })),
    ),
    [SLEEP_UNTIL]: () => tool(
      SLEEP_UNTIL,
      SLEEP_UNTIL_DESCRIPTION(h.MAX_SLEEP_SECONDS),
      { timestamp: z.iso.datetime({ offset: true }).describe('ISO-8601 timestamp with a timezone, e.g. 2026-07-10T18:00:00Z') },
      ({ timestamp }) => claudeOutcome(h, runSleepUntil(s, h, { timestamp })),
    ),
    [WAIT_FOR_TASK]: () => tool(
      WAIT_FOR_TASK,
      WAIT_FOR_TASK_DESCRIPTION(h.MAX_SLEEP_SECONDS),
      {
        id: z.string().regex(new RegExp(TASK_ID_PATTERN)).describe('The task id delegate returned, like task_<uuid>'),
        timeout_seconds: z.number().int().min(1).max(h.MAX_SLEEP_SECONDS).optional()
          .describe(`How long to wait at most, in seconds (default and max ${h.MAX_SLEEP_SECONDS})`),
      },
      ({ id, timeout_seconds }) => claudeOutcome(h, runWaitForTask(s, h, { id, timeout_seconds })),
    ),
  }
  return createSdkMcpServer({
    name: 'platform',
    version: h.VERSION,
    tools: names.map((name) => all[name]()),
  })
}

// claudeOutcome maps a run-tools outcome (#1493) onto the MCP tool result:
// a rejection is an error result, text is a plain result, and a park
// resolution is returned as-is. The Zod schema above rejects bad shapes
// before dispatch; run-tools re-checks so every harness agrees.
async function claudeOutcome(h, pending) {
  return mapOutcome(await pending, {
    error: (o) => h.textResult(o.error, true),
    text: (text) => h.textResult(text),
    park: (result) => result,
  })
}

// createClaudeDriver wires the Claude Agent SDK to a session. Throws (with
// .status when client-caused) if the SDK session cannot start; the caller owns
// publishing the session and emitting session.started.
//
// h (helpers) supplies the shared machinery still owned by server.mjs:
// { log, syncToDisk, setState, isDone, textResult, parkTurn,
//   isEscalatedTool, VERSION, MAX_SLEEP_SECONDS }
//
// opts is the test seam: startQuery stands in for the SDK's query() and
// drainGraceMs for DRAIN_REEMIT_GRACE_MS.
export function createClaudeDriver(s, spec, h, { startQuery = query, drainGraceMs = DRAIN_REEMIT_GRACE_MS } = {}) {
  const inputQueue = new PromiseQueue()
  // consumed counts input items handed to the SDK. The SDK's input pump is
  // EAGER (streamInput pops the queue within a microtask of a push), so
  // inputQueue.items.length alone says nothing at a turn boundary — the
  // idle decision snapshots this counter instead (#913).
  let consumed = 0
  let q = null
  // supportedCommands() is the initialize-time list; commands_changed is the
  // authoritative replacement when Claude discovers a skill/repo command
  // later in the session.
  let latestCommands = null
  // A command's optional model is a per-turn override. Capture the current
  // model via getContextUsage(), restore it at the result/interrupt boundary,
  // and only then release server.mjs's exclusive command admission flag.
  let commandTurn = null
  // A manual compaction in flight (#1553): the CLI marks it with a
  // compact_boundary (the counts) and a status message (success or the
  // error), and may answer the local command with a result, which is
  // consumed here rather than treated as a turn.
  let pendingCompact = null
  let compactInstructions = ''
  let compactCounts = null
  let compactGrace = null
  let awaitingCompactResult = false
  let compactResultSlot = null
  // The last assistant call's usage (#1553): its input plus cache reads and
  // writes plus output is the size of the context at that call.
  let lastAssistantUsage = null
  // The model's context window, as the last result to name one reported it.
  let modelWindow
  // The drain re-emit waiting out its grace (#1613); a turn that starts
  // drops it, because that turn's result reports idle with the live count.
  let drainReemit = null
  // Task notifications that reached the CLI during a turn (#1613). A task
  // that settles while the model writes its final reply is handed to it as
  // a turn of its own right after the result, so the result's idle counts
  // them as live work until the next turn starts or the grace passes.
  let owedNotifications = 0
  // The run loop, and whether it is being retired for a set-up change
  // (#2004): the CLI then winds down without ending the session.
  let loop = null
  let retiring = false
  // Kills the CLI when a retire won't finish (#2004): the SDK stops the
  // query and its child on abort.
  const abortController = new AbortController()

  // Task-list ledger (#1424): TodoWrite calls become durable todo.updated
  // events once their tool_result confirms the list was actually adopted.
  const todoTracker = createTodoTracker((todos) => s.pusher.emit('todo.updated', { todos }))
  // The ledger reads TodoWrite only. A CLI that stops offering it (a version
  // change, or a secret overriding CLAUDE_SESSION_ENV) empties the todo list
  // without an error, so the first init that lacks it is logged.
  let todoToolChecked = false
  // The mode the CLI runs in: the spec's, then what setPermissionMode asks
  // for and what the CLI reports (it moves itself into and out of plan mode).
  let permissionMode = spec.permission_mode || 'bypassPermissions'
  // Full access with tools that ask (#2135): the CLI asks this callback only
  // outside bypass, so it runs in default and the callback allows the rest.
  const cliMode = (mode) => (mode === 'bypassPermissions' && spec.escalate_servers?.length ? 'default' : mode)
  // Plan mode returns to what the CLI ran in before it, which then reads as
  // default: where it came from says whether that was full access.
  let planFrom = null
  const followCliMode = (reported) => {
    if (reported === cliMode(permissionMode)) return
    if (reported === 'plan') {
      planFrom = permissionMode
      permissionMode = 'plan'
      return
    }
    permissionMode = reported === cliMode(planFrom) && permissionMode === 'plan' ? planFrom : reported
    planFrom = null
  }
  // setPermissionMode calls in flight; meanwhile the CLI may still report the
  // mode it is leaving.
  let modeChanges = 0

  // The platform tools this session gets (#803, #1911), and their claude
  // names. They park the turn and run nothing, so no person is ever asked to
  // approve one, in any mode: allowedTools tells the CLI so, and canUseTool
  // allows them should it ask anyway. So it is with looking through the
  // session's own memories.
  const platformTools = platformToolNames(spec)
  const unasked = new Set([...platformTools.map((n) => PLATFORM_PREFIX + n), ...MEMORY_READS])

  const canUseTool = async (toolName, input, opts = {}) => {
    // After /end, the in-flight turn may still reach for another tool; a new
    // pending prompt would wedge the wind-down forever, so deny immediately
    // (no permission.request event — there is nobody left to answer it).
    if (s.ending) {
      return { behavior: 'deny', message: 'session ended', interrupt: false }
    }
    if (unasked.has(toolName)) return { behavior: 'allow' }
    // Full access asks nobody. The CLI still calls this in bypassPermissions
    // for the checks it lets no mode or rule skip: an rm whose target it
    // can't resolve, one on the working directory or a parent of it, a
    // shell -c script that runs rm (decisionReason says which). Parked, they
    // stop a run nobody watches and a chat whose client shows no such prompt
    // (kaizen renders questions only). Still for the person: a question, a
    // plan to approve, and a call someone's permissions.ask rule names.
    if (permissionMode === 'bypassPermissions' && !PERSON_TOOLS.has(toolName) && !opts.matchedAskRule && !h.isEscalatedTool(toolName, spec.escalate_servers)) {
      h.log(`full access: allowing ${toolName}${typeof opts.decisionReason === 'string' ? ` (${opts.decisionReason})` : ''}`)
      return { behavior: 'allow' }
    }
    // Autonomous runs (#731) execute unattended: auto-approve every tool
    // except the connectors the agent's policy marks for escalation. Interactive
    // sessions fall through and prompt for everything (a human is watching the
    // timeline). When nothing escalates, the CP keeps permissionMode
    // 'bypassPermissions' and only the checks above reach this callback.
    // A question rides the permission channel in the one platform shape
    // (#1559): positional ids on the way out, answers keyed by them on the
    // way back and re-keyed by question text for the SDK. kind: question is
    // the harness-neutral discriminator (#1555). Run auto-approve must never
    // answer one (#1912): an allow without answers is fabricated certainty.
    const isQuestion = toolName === 'AskUserQuestion'
    if (!isQuestion && spec.auto_approve && !h.isEscalatedTool(toolName, spec.escalate_servers)) {
      return { behavior: 'allow' }
    }
    const requestId = randomUUID()
    const platformInput = isQuestion ? claudeQuestionInput(input) : input
    s.pusher.emit('permission.request', {
      request_id: requestId,
      tool_name: toolName,
      input: platformInput,
      tool_use_id: opts.toolUseID,
      ...(isQuestion ? { kind: 'question' } : {}),
      ...(typeof opts.decisionReason === 'string' ? { decision_reason: opts.decisionReason } : {}),
    })
    // Parked on a human decision: for the control plane the session is now
    // quiescent, so mark it 'blocked' — the idle-suspend loop may snapshot the
    // VM (preserving this promise) at zero compute cost (#731).
    h.setState(s, 'blocked')
    // Resolved by POST /permissions/{request_id}; the SDK keeps the tool call
    // paused for as long as this promise stays pending (a browser approval can
    // take minutes). The abort signal fires on interrupt/session teardown.
    const decision = await new Promise((resolve) => {
      s.pending.set(requestId, { resolve, toolName, input: platformInput, ...(isQuestion ? { kind: 'question' } : {}), ts: Date.now() })
      opts.signal?.addEventListener(
        'abort',
        () => {
          if (s.pending.delete(requestId)) {
            s.pusher.emit('permission.decision', permissionDecisionPayload(requestId, { behavior: 'cancel' }))
            resolve({ behavior: 'deny', message: 'canceled', interrupt: false })
          }
          h.resumeIfUnblocked(s)
        },
        { once: true },
      )
    })
    return isQuestion ? claudeQuestionDecision(input, platformInput, decision) : decision
  }

  // One claude installation per workspace (#1347): drive the volume's native
  // install instead of an SDK-bundled copy, so harness and interactive
  // sessions run the same (self-updating) version. Logged so the floating
  // version spread stays observable fleet-wide (the CLI's exact version
  // arrives in the sdk.system init event).
  const claudeExecutable = resolveClaudeExecutable()
  h.log(`claude session: using CLI at ${claudeExecutable}`)

  const env = brokeredModelEnv({ ...CLAUDE_SESSION_ENV, ...process.env, ...(spec.env || {}), ...CLAUDE_MEMORY_OFF })
  if (brokeredModelSettings()) h.log('claude session: model requests go through the platform')
  const disallowedTools = claudeDisallowedTools(spec)
  if (spec.web_off) h.log('claude session: internet access is off; WebSearch and WebFetch are not offered')
  const options = {
    cwd: spec.cwd || process.env.HOME || '/home/agent',
    env,
    pathToClaudeCodeExecutable: claudeExecutable,
    includePartialMessages: true,
    abortController,
    permissionMode: cliMode(permissionMode),
    // The Agent SDK refuses both an initial bypass mode and a later
    // setPermissionMode('bypassPermissions') unless this construction-time
    // opt-in is present. Setting it does not itself bypass anything — the
    // permissionMode above remains authoritative — but it lets an interactive
    // session's Ask/Bypass selector work for the lifetime of the SDK query.
    allowDangerouslySkipPermissions: true,
    // A question without anyone to answer it, and the web tools of an agent
    // whose internet access is off (claudeDisallowedTools).
    ...(disallowedTools.length > 0 ? { disallowedTools } : {}),
    allowedTools: [...unasked],
    // The Agent SDK defaults to an EMPTY system prompt and no settings files.
    // Interactive sessions want stock Claude Code behavior: the claude_code
    // preset plus the seeded ~/.claude/CLAUDE.md platform instructions ('user')
    // and the repo's CLAUDE.md ('project').
    //
    // snapshot: false — every session runs on the append the control plane
    // built for it (#1832). By default the CLI records the system prompt on a
    // conversation's first request and sends that record on every resume,
    // ignoring a later append until compaction (probed on 2.1.289). A chat
    // shared since would then still run on its owner's private memory index,
    // without the shared-chat prompt. It must be false on EVERY session: one
    // that records puts the old prompt back for the next resume. The cost is
    // a prompt-cache miss when the append changed between sessions. Every
    // CLI a workspace volume can hold honors it: up to 2.1.252 none records
    // a prompt that has an append, and 2.1.257, the next release, brought
    // the option along with recording.
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      ...(spec.append_system_prompt ? { append: spec.append_system_prompt } : {}),
      snapshot: false,
    },
    settingSources: ['user', 'project'],
    canUseTool,
    stderr: (line) => h.log('[claude stderr]', line),
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.resume_sdk_session_id ? { resume: spec.resume_sdk_session_id } : {}),
    extraArgs: {
      ...(spec.effort ? { effort: spec.effort } : {}),
      settings: JSON.stringify(sessionSettings()),
    },
    // Connector tools (#730): the CP passes SDK mcpServers entries verbatim —
    // typically one http entry (gateway endpoint + platform bearer token).
    // Tool calls surface as mcp__{server}__{tool} through canUseTool. The
    // in-process 'platform' server (#803) is mounted when the session has a
    // platform tool (unattended runs, and chats with task_waits, #1911); the
    // name stays reserved either way (the CP refuses connectors slugged
    // 'platform').
    mcpServers: (() => {
      const servers = { ...(spec.mcp_servers || {}) }
      if (platformTools.length > 0) {
        if (servers.platform) h.log(`warning: connector server 'platform' is shadowed by the platform tools`)
        servers.platform = buildPlatformServer(s, h, platformTools)
      }
      return servers
    })(),
  }

  async function* input() {
    for (;;) {
      const item = await inputQueue.next()
      if (item === CLOSED) return
      consumed++
      // A control item (#1553: the compact command) is not a turn: the
      // session stays idle, held by the daemon's reservation instead.
      if (item.__control) {
        const { __control, ...plain } = item
        yield plain
        continue
      }
      // A real prompt after a compaction owns every later result.
      awaitingCompactResult = false
      // Consuming an input item means a turn is starting (or steering is
      // flowing into a running one — setState no-ops then). This is the
      // working-side half of the status derivation (#913): it heals the
      // transient idle when a message lands in the instant around a result.
      startWorking()
      yield item
    }
  }

  // One background-task ledger per CLI process (#1712): the level signal
  // starts empty with the process, and entries live as long as its shells can.
  s.backgroundTasks = createTaskLedger(options.env)

  // A synchronous throw here (option validation, spawn setup) propagates to
  // the caller, which owns not publishing a half-initialized session.
  q = startQuery({ prompt: input(), options })

  // Every flip to working is a turn starting or steering into a live one,
  // and a turn reports idle with the live background count when it ends, so
  // a drain re-emit still waiting out its grace is dropped.
  function startWorking() {
    clearTimeout(drainReemit)
    drainReemit = null
    h.setState(s, 'working')
  }

  // The CLI opens every turn with an init, including a turn it starts on its
  // own to hand a settled background task's notification to the model
  // (#1613). No input is consumed for that turn, so the init is the only
  // sign of it: flip working before the init is emitted, so the init and the
  // rest of the turn carry the turn's ID and its result settles idle like any
  // other. A prompted turn is already working here, and a starting turn
  // takes the notifications queued for it. Skipped:
  //  - a manual compaction, which also opens with an init (#1601 trace, seq
  //    61) but is not a turn: the session stays idle under the daemon's
  //    reservation (#1553);
  //  - an interrupt still draining: the init is most likely the aborted
  //    turn's own, and handleInterrupt owns the idle decision, so a result
  //    landing inside the drain skips the idle flip and would leave the
  //    session working. A turn the CLI does start there settles through the
  //    interrupt-raced re-emit, as before.
  function onInit() {
    owedNotifications = 0
    if (s.state !== 'idle' || pendingCompact || awaitingCompactResult || h.isTurnDraining(s)) return
    startWorking()
  }

  // Background-task ledger (#1251). A settle that drains the ledger while
  // the session is already idle is re-announced: the CP deferred run
  // completion on the earlier idle status (it carried a non-zero count), and
  // with the turn over nothing else would ever emit the zero it is waiting
  // for. A notification mid-turn is owed work the result reports (#1613).
  function applyTaskLedger(msg) {
    if (msg.subtype === 'task_notification' && s.state !== 'idle') owedNotifications++
    const hadBackground = countBackgroundTasks(s.backgroundTasks) > 0
    applyTaskMessage(s.backgroundTasks, msg)
    if (hadBackground && s.state === 'idle' && countBackgroundTasks(s.backgroundTasks) === 0) armDrainReemit()
  }

  // The zero waits out a grace: a settled task usually wakes the CLI into a
  // turn of its own (#1613), and a zero landing just before that turn starts
  // would complete the run and release the VM under it. Raw emit, because
  // setState suppresses same-state transitions (precedent: the
  // interrupt-raced result re-emit below).
  function armDrainReemit() {
    clearTimeout(drainReemit)
    // A retired CLI's count is not the session's anymore (#2004).
    if (retiring) return
    drainReemit = setTimeout(() => {
      drainReemit = null
      if (s.state === 'idle' && countBackgroundTasks(s.backgroundTasks) === 0) {
        s.pusher.emit('session.status', { state: 'idle', background_tasks: 0 })
      }
    }, drainGraceMs)
    drainReemit.unref?.()
  }

  async function listCommands() {
    if (latestCommands === null) {
      latestCommands = normalizeCommandList(await q.supportedCommands())
    }
    return latestCommands.map((command) => ({
      ...command,
      ...(command.aliases ? { aliases: [...command.aliases] } : {}),
    }))
  }

  async function finishCommandTurn() {
    const turn = commandTurn
    if (!turn) return
    commandTurn = null
    try {
      if (turn.restoreModel) await q.setModel(turn.model)
    } catch (err) {
      h.log(`command model restore failed: ${err?.message || err}`)
    } finally {
      s.controlBusy = null
    }
  }

  function compactedPayload(msg) {
    const meta = msg.compact_metadata || {}
    return {
      ...(Number.isFinite(meta.pre_tokens) ? { pre_tokens: meta.pre_tokens } : {}),
      ...(Number.isFinite(meta.post_tokens) ? { post_tokens: meta.post_tokens } : {}),
    }
  }

  // The CLI marks every compaction with a compact_boundary system message,
  // manual and automatic alike, and closes a manual one with a status
  // message (compact_result success/failed). A manual one someone asked for
  // is recorded when it succeeds, outside any turn, with the instructions
  // it ran with; any other boundary is the harness compacting on its own and
  // is recorded as such, so the timeline is honest about where context moved.
  function onCompactBoundary(msg) {
    const trigger = msg.compact_metadata?.trigger === 'manual' ? 'manual' : 'auto'
    if (pendingCompact && trigger === 'manual') {
      compactCounts = compactedPayload(msg)
      // The status message normally follows at once; a CLI that sends none
      // still compacted.
      clearTimeout(compactGrace)
      compactGrace = setTimeout(() => finishCompact('success'), COMPACT_STATUS_GRACE_MS)
      compactGrace.unref?.()
      return
    }
    s.pusher.emit('context.compacted', { trigger, ...compactedPayload(msg) })
  }

  function onCompactStatus(msg) {
    if (!pendingCompact || !msg.compact_result) return
    finishCompact(msg.compact_result, msg.compact_error)
  }

  function finishCompact(result, error) {
    clearTimeout(compactGrace)
    compactGrace = null
    const waiting = pendingCompact
    if (!waiting) return
    pendingCompact = null
    if (result !== 'success') {
      const e = new Error(`the harness did not compact${error ? `: ${String(error).slice(0, 300)}` : ''}`)
      e.status = 409
      waiting.reject(e)
      return
    }
    const payload = {
      trigger: 'manual',
      ...(compactInstructions ? { instructions: compactInstructions } : {}),
      ...(compactCounts || {}),
    }
    compactCounts = null
    // Explicit null: a compaction is not a turn (the daemon syncs before
    // answering).
    s.pusher.emit('context.compacted', payload, { turnId: null })
    waiting.resolve(payload)
    void emitContextUsage()
  }

  // The session model's context window from a result's per-model usage
  // (#1553). modelUsage is keyed by the API model name while spec.model may
  // be a family alias, so an exact key, then a key that starts with it, then
  // the only entry; several entries with no match (subagents on other
  // models) report no window rather than a wrong one.
  function sessionModelWindow(modelUsage) {
    const entries = Object.entries(modelUsage || {})
    if (entries.length === 0) return undefined
    const wanted = spec.model || ''
    const match = (wanted && entries.find(([k]) => k === wanted)) ||
      (wanted && entries.find(([k]) => k.startsWith(wanted))) ||
      (entries.length === 1 ? entries[0] : null)
    return match?.[1]?.contextWindow
  }

  // Context usage after a compaction (#1553), where no result carries it:
  // the SDK's own accounting, one control request, best effort. Its maxTokens
  // (and rawMaxTokens) is where Claude Code compacts, 400k on a 1M model since
  // 2.1.334, so the window the last result reported is the one to show.
  async function emitContextUsage() {
    if (s.state === 'ended' || s.state === 'error') return
    try {
      const u = await q.getContextUsage()
      if (s.state === 'ended' || s.state === 'error') return
      const payload = contextUsagePayload(u?.totalTokens, modelWindow ?? u?.maxTokens)
      if (payload) s.pusher.emit('context.usage', payload, { turnId: null })
    } catch (err) {
      h.log(`context usage unavailable: ${err?.message || err}`)
    }
  }

  function rejectPendingCompact(message, status = 502) {
    if (!pendingCompact) return
    clearTimeout(compactGrace)
    compactGrace = null
    const waiting = pendingCompact
    pendingCompact = null
    const e = new Error(message)
    e.status = status
    waiting.reject(e)
  }

  function queueMessage(text) {
    if (inputQueue.closed) return false
    inputQueue.push({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
      session_id: s.sdkSessionId || '',
    })
    startWorking()
    return true
  }

  async function runLoop() {
    try {
      for await (const msg of q) {
        switch (msg.type) {
          case 'system':
            if (msg.subtype === 'init') {
              if (msg.session_id) s.sdkSessionId = msg.session_id
              if (!todoToolChecked && Array.isArray(msg.tools)) {
                todoToolChecked = true
                if (!msg.tools.includes('TodoWrite')) {
                  h.log(`warning: claude ${msg.claude_code_version || '(unknown version)'} offers no TodoWrite tool; the session's todo list will stay empty`)
                }
              }
              onInit()
            }
            if (msg.subtype === 'commands_changed') {
              latestCommands = normalizeCommandList(msg.commands)
            }
            if (msg.subtype === 'compact_boundary') onCompactBoundary(msg)
            if (msg.subtype === 'status') onCompactStatus(msg)
            if ((msg.subtype === 'init' || msg.subtype === 'status') && typeof msg.permissionMode === 'string' && modeChanges === 0) {
              followCliMode(msg.permissionMode)
            }
            applyTaskLedger(msg)
            s.pusher.emit('sdk.system', msg)
            break
          case 'assistant':
            // The main agent's calls only: a subagent's usage is its own
            // context, not this conversation's.
            if (msg.message?.usage && !msg.parent_tool_use_id) lastAssistantUsage = msg.message.usage
            s.pusher.emit('sdk.assistant', msg)
            todoTracker.onAssistant(msg)
            break
          case 'user':
            s.pusher.emit('sdk.user', msg)
            todoTracker.onToolResult(msg)
            break
          case 'result': {
            // The CLI's answer to the compact command (#1553): not a turn.
            // Before any boundary it means nothing was compacted; after one
            // it is consumed so it never lands on the timeline as a turn.
            if (awaitingCompactResult) {
              awaitingCompactResult = false
              if (pendingCompact) {
                const text = typeof msg.result === 'string' && msg.result.trim() ? msg.result.trim().slice(0, 300) : ''
                rejectPendingCompact(text ? `the harness did not compact: ${text}` : 'the harness did not compact', 409)
              }
              compactResultSlot?.resolve(msg)
              await h.syncToDisk()
              break
            }
            s.lastResult = {
              subtype: msg.subtype,
              duration_ms: msg.duration_ms,
              num_turns: msg.num_turns,
              total_cost_usd: msg.total_cost_usd,
              usage: msg.usage,
            }
            // Snapshot the consumption counter BEFORE the sync: anything the
            // SDK pulls during that (up to seconds long) window arrived after
            // the CLI's turn already ended, so it starts a NEW turn — flipping
            // idle then would stamp a live turn idle, and nothing would ever
            // flip it back (both 'working' setStates no-op mid-'working').
            const consumedBefore = consumed
            // The transcript must be durable BEFORE the result is observable:
            // for a session-plane run the CP reacts to sdk.result by tearing
            // the VM down (#888).
            await h.syncToDisk()
            const resultIsDraining = h.isTurnDraining(s)
            s.pusher.emit('sdk.result', msg)
            // Context usage (#1553) from what the turn already carried: the
            // last call's usage against the window the result reports for
            // the session's model. Session-level, so outside any turn. The
            // reading is this turn's own: a turn that made no call reports
            // none, rather than the previous turn's size again (#2095).
            {
              const window = sessionModelWindow(msg.modelUsage)
              // Not from a command run on another model, nor from a turn that
              // made no call: modelUsage may then name only an earlier model.
              if (window && lastAssistantUsage && !commandTurn?.restoreModel) modelWindow = window
              const usage = contextUsagePayload(contextTokensFromUsage(lastAssistantUsage), window)
              lastAssistantUsage = null
              if (usage) s.pusher.emit('context.usage', usage, { turnId: null })
            }
            // handleInterrupt owns the idle decision for an aborted provider
            // turn. A fresh message may already have opened canonical turn B;
            // this retired result must neither close nor rotate that turn.
            if (resultIsDraining) break
            // A result is the SDK's stopping point; the only question is
            // whether more input arrived. Input consumed BEFORE this result
            // was incorporated into the turn it closes (queued-message
            // steering semantics) — no per-message turn ledger: messages sent
            // mid-turn are steering and never produce their own result, so
            // counting them wedges the session in 'working' forever (#913).
            if (inputQueue.items.length === 0 && consumed === consumedBefore) {
              // Idle statuses carry the live background-task count (#1251):
              // a non-zero count tells the CP to defer run completion (the
              // VM release would kill the tasks) until the drain re-emit.
              // Notifications that reached the CLI during this turn count
              // too (#1613): the CLI may start a turn for them right after
              // this result, and the grace re-emits zero if it does not.
              const owed = owedNotifications
              owedNotifications = 0
              const live = countBackgroundTasks(s.backgroundTasks)
              const bg = live + owed
              if (owed > 0 && live === 0) armDrainReemit()
              if (s.state === 'idle') {
                // An interrupt flipped the session idle while the result was
                // still syncing, so its idle event outran this result and the
                // CP evaluated run completion without it. Re-emit so the CP
                // re-evaluates with the result recorded.
                s.pusher.emit('session.status', { state: 'idle', background_tasks: bg })
              } else {
                h.setState(s, 'idle', { background_tasks: bg })
              }
            } else {
              // The eager input pump consumed a prompt after the provider
              // ended this CLI turn but before sync(1) returned. Keep the
              // session working while rotating the canonical boundary so the
              // newly consumed prompt is not attributed to the old turn.
              h.rotateTurn(s)
            }
            // Release command exclusivity only after the idle/rotate boundary
            // is emitted. A message admitted between sdk.result and idle would
            // otherwise become steering and make the synchronous caller wait
            // for an unrelated second result.
            await finishCommandTurn()
            break
          }
          case 'stream_event':
            s.pusher.emit('sdk.partial', msg, { ephemeral: true })
            break
          default:
            // Forward unknown SDK message types durably rather than dropping
            // them: the CP/UI can ignore what it doesn't know.
            s.pusher.emit('sdk.' + msg.type, msg)
        }
      }
      // Sync BEFORE the state flip: shutdown() waits on isDone(s), and the
      // moment the state is terminal it may drain and exit — the state set and
      // the terminal emit must stay adjacent so isDone always implies the
      // terminal event is queued.
      rejectPendingCompact('session ended', 409)
      await h.syncToDisk()
      // Retired (#2004): the session goes on, on the CLI that replaces this one.
      if (retiring) return
      s.state = 'ended'
      clearTaskLedger(s.backgroundTasks) // the SDK process is winding down; its tasks die with it
      s.pusher.emit('session.ended', { sdk_session_id: s.sdkSessionId, last_result: s.lastResult })
    } catch (err) {
      h.log(`session ${s.id} failed: ${err?.stack || err}`)
      rejectPendingCompact('session failed', 502)
      await finishCommandTurn()
      const c = classifyRunError(err)
      // Best-effort even on the error path: the CP may still tear the VM down,
      // and whatever transcript exists is worth keeping resumable. Synced
      // before the state flip for the same isDone invariant as above.
      await h.syncToDisk()
      // A CLI failing on its way out of a set-up change (#2004) is still out:
      // the replacement resumes the transcript.
      if (retiring) return
      s.state = 'error'
      clearTaskLedger(s.backgroundTasks)
      s.pusher.emit('session.error', { message: c.message, cause: c.cause, detail: c.detail })
    }
  }

  return {
    harness: 'claude',

    start() {
      loop = runLoop()
    },

    // queueMessage returns false when the session no longer accepts input
    // (post-/end); the caller renders the 409.
    queueMessage,

    listCommands,

    async invokeCommand({ command, arguments: argumentsText, model, pendingContext }) {
      const commands = await listCommands()
      const resolved = resolveCommand(commands, command)
      if (!resolved) {
        const available = commands.map((item) => item.name)
        const e = new Error(
          `unknown command '${command}'${available.length ? ` (available: ${available.join(', ')})` : ''}`,
        )
        e.status = 400
        throw e
      }

      let previousModel
      let restoreModel = false
      if (model) {
        // The restore target is the session's durable model first (#1552:
        // spec.model follows a persistent switch); the SDK's live model is
        // the fallback for a session on the CLI default, where an undefined
        // restore correctly resets to that default.
        const usage = await q.getContextUsage()
        previousModel = spec.model || usage?.model || undefined
        await q.setModel(model)
        restoreModel = true
      }
      commandTurn = { restoreModel, model: previousModel }
      const prompt = commandPrompt(command, argumentsText, pendingContext)
      if (!queueMessage(prompt)) {
        await finishCommandTurn()
        return null
      }
      return {
        command: resolved.name,
        visible: commandPrompt(command, argumentsText),
      }
    },

    async interrupt() {
      rejectPendingCompact('compaction interrupted', 409)
      // Parks are canceled by handleInterrupt (shared machinery) before the
      // driver is invoked — no park may be pending here.
      // Snapshot before the awaits: a message consumed during the interrupt
      // or the sync below is a fresh turn the idle flip must not clobber
      // (#913).
      const consumedBefore = consumed
      try {
        await q.interrupt()
        if (inputQueue.items.length === 0 && consumed === consumedBefore) {
          // This idle can complete a run CP-side (a result from an earlier
          // turn suffices) and trigger teardown — make whatever the aborted
          // turn appended to the transcript durable first (#888).
          await h.syncToDisk()
          if (consumed === consumedBefore) {
            // Interrupt does NOT clear the ledger: the harness kills
            // background subagents (their settle messages drain it) but
            // background shells survive the interrupt and stay counted.
            h.setState(s, 'idle', { background_tasks: countBackgroundTasks(s.backgroundTasks) })
          }
        }
      } catch (err) {
        h.log(`interrupt failed: ${err?.message || err}`)
      } finally {
        await finishCommandTurn()
      }
    },

    // The tools that ask changed (#2135): full access runs the CLI where this
    // callback hears them. Any other mode is left as it is.
    async askToolsChanged() {
      if (permissionMode === 'bypassPermissions') await q.setPermissionMode(cliMode(permissionMode))
    },
    async setPermissionMode(mode) {
      // Leaving full access holds from the request on, entering it once the
      // CLI is in it: an ask in between goes to the person either way.
      const previous = permissionMode
      planFrom = mode === 'plan' ? previous : null
      if (mode !== 'bypassPermissions') permissionMode = mode
      modeChanges++
      try {
        await q.setPermissionMode(cliMode(mode))
      } catch (err) {
        permissionMode = previous
        throw err
      } finally {
        modeChanges--
      }
      permissionMode = mode
    },

    // Persistent model switch (#1552): the SDK query runs in streaming-input
    // mode, so setModel is legal at any turn boundary and leaves the
    // transcript intact — the same call /command uses for its override,
    // minus the restore. Effort is refused: it rides extraArgs at query()
    // construction and the SDK has no setter, so honouring it would mean a
    // new query resuming the same session (the CP refuses it first; this is
    // the VM-side guarantee). Empty = keep. The daemon calls this only while
    // idle and outside a command turn, so no restore is pending to undo.
    async setModel({ model, effort }) {
      if (effort) {
        const e = new Error("the claude harness fixes the reasoning effort for the session's lifetime")
        e.status = 400
        throw e
      }
      if (model) {
        await q.setModel(model)
        spec.model = model
        modelWindow = undefined
      }
    },

    // Manual compaction (#1553): the CLI's own /compact, queued as a user
    // message (the SDK has no compact control verb), completes with a
    // compact_boundary. Whether a result follows the local command in
    // stream-json mode is not something the SDK types promise, so the state
    // is settled here either way: a result flips idle on its own; without
    // one, idle is restored after a short grace unless new input arrived.
    async compact({ instructions } = {}) {
      // The daemon's reservation keeps a second call out; this is the
      // driver's own invariant, not a route.
      if (pendingCompact) throw Object.assign(new Error('a compaction is already in flight'), { status: 409 })
      const slot = pendingWithTimeout(COMPACT_TIMEOUT_MS, 'compaction timed out')
      pendingCompact = slot
      compactInstructions = instructions || ''
      compactCounts = null
      if (inputQueue.closed) {
        rejectPendingCompact('session is not accepting input', 409)
      } else {
        // A control item: consumed without the working flip a prompt gets.
        awaitingCompactResult = true
        inputQueue.push({
          __control: true,
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: `/compact${instructions ? ` ${instructions}` : ''}` }] },
          parent_tool_use_id: null,
          session_id: s.sdkSessionId || '',
        })
      }
      let payload
      try {
        payload = await slot.promise
      } catch (err) {
        // Only a timeout leaves the slot recorded as in flight (every other
        // rejection clears it first). The CLI never answered, so nothing it
        // sends later belongs to this compaction; left set, it would refuse
        // every later compaction and hide self-started turns (#1613).
        if (pendingCompact === slot) {
          pendingCompact = null
          awaitingCompactResult = false
        }
        throw err
      }
      if (awaitingCompactResult) {
        const resultSlot = pendingWithTimeout(COMPACT_RESULT_GRACE_MS, 'no result')
        resultSlot.promise.catch(() => {})
        compactResultSlot = resultSlot
        await resultSlot.promise.catch(() => {})
        compactResultSlot = null
        awaitingCompactResult = false
      }
      return payload
    },

    // Graceful end: the current turn finishes (an abrupt stop is what
    // /interrupt is for). The caller has already set s.ending and canceled
    // pending permissions/parks.
    beginEnd() {
      rejectPendingCompact('session ended', 409)
      inputQueue.close()
    },

    // A set-up change (#2004): the daemon calls this between turns. The CLI
    // exits as on End, but the session carries on — no terminal state or
    // event — and nothing of this CLI's may touch the session afterwards.
    // Resolves once the CLI is gone and its transcript synced.
    async retire() {
      retiring = true
      rejectPendingCompact('the session is restarting on a new set-up', 409)
      clearTimeout(drainReemit)
      drainReemit = null
      inputQueue.close()
      await loop
      clearTimeout(drainReemit)
      drainReemit = null
    },

    // A retire that won't finish (#2004): a CLI keeps its input open until
    // its background agents exit, or may not answer at all. Aborting kills
    // it, and the run loop ends.
    forceStop() {
      retiring = true
      inputQueue.close()
      abortController.abort()
    },

    // Daemon shutdown: stop input, abort the in-flight turn. The caller
    // handles pending cancellation and waits for the terminal emit.
    async shutdownStop() {
      rejectPendingCompact('daemon shutting down', 409)
      inputQueue.close()
      try {
        await q?.interrupt()
      } catch {
        // best-effort
      } finally {
        await finishCommandTurn()
      }
    },
  }
}
