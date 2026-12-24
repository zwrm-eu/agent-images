// A session's process: zwrm-agentd's in-VM half of ONE interactive coding-agent
// session (#709). It serves the sessions API on a Unix socket to whoever
// started it, which is the front of an agent's own computer (front.mjs, the
// daemon the control plane talks to, one of these per session, #2830) or a
// session host (session-host.mjs, #2474), and pushes the session's event stream
// to a control-plane callback URL. It takes one session and ends after it.
// See designs/AGENT_SESSIONS.md.
//
// The harness-specific half of a session lives in drivers/ (#1063): the
// claude driver wraps the Claude Agent SDK, the pi driver embeds the pi
// coding-agent SDK, and the codex driver speaks JSON-RPC to `codex app-server`
// (#1088). This file owns everything harness-neutral of a session — HTTP
// surface, auth, event pusher, permission/park bookkeeping, lifecycle.
//
// Event contract:
//  - every event gets a session-monotonic seq from a single counter, so
//    ordering is total across durable and ephemeral events;
//  - `ephemeral: true` marks token-stream partials (sdk.partial) the control
//    plane fans out live but does not persist — replay needs only durable
//    events, since the complete sdk.assistant message supersedes its partials;
//  - pushes are batched, single-in-flight, in-order, retried with backoff,
//    and idempotent for the receiver (dedup on (session_id, seq));
//  - no event can hold up the ones behind it (#1631): durable payloads are
//    size-bounded at emit, batches by bytes as well as count, and a batch
//    the control plane refuses as too large is split until the refused
//    event stands alone, then replaced by a stub under its seq. Any other
//    refusal is retried like a 5xx, so a durable event is never dropped.
//    See event-pusher.mjs.

import { createServer } from 'node:http'
import { CredentialBroker } from './credential-broker.mjs'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { finished } from 'node:stream'
import { resolve as pathResolve } from 'node:path'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { DRIVERS, HARNESS_CAPS, HARNESS_MODES, unsupportedPermissionMode } from './drivers/registry.mjs'
import { handlePlatformTool } from './drivers/opencode-run-tools.mjs'
import { answeredQuestions } from './drivers/questions.mjs'
import { NEW_MESSAGE, NEW_MESSAGE_CANCELS, parkCancellations, parkDeadlineError } from './drivers/run-tools.mjs'
import { clearTaskLedger, countBackgroundTasks, createTaskLedger } from './drivers/claude-tasks.mjs'
import { seedState, waitSeedClear, SEED_WAIT_MAX_MS, SEED_FAILED_MESSAGE } from './seedgate.mjs'
import { EventPusher } from './event-pusher.mjs'
import { decisionForRequest, permissionDecisionPayload } from './event-payloads.mjs'
import { RecentIds, cleanAuthor, cleanMessageId, cleanVia, prepareMessage } from './message-context.mjs'
import { badRequest, parseBody, readRaw } from './http-api.mjs'
import { checkCreate, PERMISSION_MODES } from './create-spec.mjs'
import {
  filterHeld,
  heldMessage,
  keepsInput,
  mayDecide,
  OWNER_ANSWERS_MESSAGE,
  parseSetup,
  readyToSwap,
  RETIRE_ABORT_MS,
  retireGrace,
  settledWithin,
  SETUP_APPLY_FALLBACK_MS,
  SETUP_POLL_MS,
  setupExpired,
  setupSignaled,
  setupSpec,
  SWITCHING_MESSAGE,
  UNDELIVERED_MESSAGE,
} from './session-setup.mjs'
import { END_IDLE_GRACE_MS, END_POLL_MS, END_STOP_GRACE_MS, endOverdue } from './session-end.mjs'
import { loadImageMCPServers, withImageServers } from './image-mcp.mjs'
import { computerState } from './computer.mjs'
import { codexLoginClient } from './drivers/codex-login.mjs'
import { hostedFetch, IdleRelease, Transcript } from './hosted.mjs'
import {
  executeShellCommand,
  MAX_SHELL_OUTPUT_BYTES,
  normalizeCommandName,
  requireIdle,
  requireNotBusy,
  shellContext,
  supportsCommandDriver,
  supportsModelSwitchDriver,
  supportsCompactDriver,
  withControl,
} from './session-control.mjs'

// An agent's `pkill -x node` or `pkill -f node` must not reach the daemon: it
// runs under the same user, nothing restarts it, and its session and VM go with
// it. This renames the process and its command line, so those miss it. A signal
// sent to its pid still stops it.
process.title = 'zwrm-agentd'

// The harnesses this daemon build can host live in drivers/registry.mjs
// (imported above): one table drives the accepted spec.harness values, the
// /healthz harness caps, the construct dispatch, and per-harness permission
// modes, so they cannot drift apart again (#1160).

// Platform sleep cap (#803): a sleeping run holds its workspace slot, a
// memory-sized snapshot, and a reserved IP — hours are fine, days are not.
// Longer waits belong to ending the turn with a handoff + a follow-up run
// (see the tool descriptions and the run preamble).
const MAX_SLEEP_SECONDS = 6 * 3600

// PROCESS tells this process from the one before it at the same address: what a
// message was sent to, and whether that still runs (#2786).
const PROCESS = randomUUID()

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
  } catch {
    return 'unknown'
  }
})()

function log(...args) {
  console.log(new Date().toISOString(), ...args)
}

// syncToDisk durably flushes the guest page cache before a terminal event is
// pushed: the control plane tears the VM down as soon as it observes
// sdk.result / session.ended, and a teardown that misses the guest's graceful
// window force-kills Firecracker with every dirty page — including the SDK
// transcript tail that keyed-workspace resume depends on. A truncated
// transcript resumes as a half-done task and the next run repeats it (#888).
// sync(1) is guest-wide, but the VM is small and the write is what we're
// here for; bounded so a wedged disk can't stall event delivery.
function syncToDisk() {
  return new Promise((resolve) => {
    // Belt: execFile's timeout TERMs a merely-slow child so stragglers get
    // reaped. Braces: the outer timer resolves even when the child is stuck
    // in D-state and cannot die — event delivery must never wedge on a disk.
    const timer = setTimeout(() => {
      log('syncToDisk: sync still running after 10s; proceeding without it')
      resolve()
    }, 10_000)
    execFile('sync', { timeout: 10_000 }, (err) => {
      clearTimeout(timer)
      if (err) log(`syncToDisk: sync failed: ${err?.message || err}`)
      resolve()
    })
  })
}

// ---- config -----------------------------------------------------------------

const cfgPath = process.env.ZWRM_AGENTD_CONFIG
if (!cfgPath) {
  console.error('ZWRM_AGENTD_CONFIG is not set')
  process.exit(1)
}
let config
try {
  config = JSON.parse(readFileSync(cfgPath, 'utf8'))
} catch (err) {
  console.error(`failed to read daemon config ${cfgPath}: ${err.message}`)
  process.exit(1)
}
if (typeof config.token !== 'string' || config.token === '') {
  console.error(`daemon config ${cfgPath} has no token`)
  process.exit(1)
}
// A process on a session host (#2474): one conversation of an agent without a
// computer. It reaches the platform through a socket of its own, keeps the
// conversation in the control plane and ends by itself. Nothing that works on a
// computer exists in it.
const HOSTED = config.hosted || null
// On a computer this process ends with the front that started it.
if (!HOSTED) process.env.ZWRM_AGENTD_PORT = String(config.port)
const metadataURL = config.metadata_url
const broker = new CredentialBroker({
  metadataURL,
  machineID: config.machine_id,
  platformURL: config.platform_url,
  // The workspace's own identity and the port a CLI finds it at are the
  // front's; on a session host there are none.
  sessionOnly: true,
  ...(HOSTED ? {
    fetchImpl: hostedFetch({ socketPath: HOSTED.upstream_socket, platformURL: config.platform_url, metadataURL }),
  } : {}),
  diagnostic: (message, recovered) => {
    log('identity renewal:', message)
    if (session && !isDone(session)) session.pusher.emit(recovered ? 'credential.recovered' : 'credential.error', { message }, { ephemeral: true })
  },
})
await broker.start()


// Hash both sides so the comparison is constant-time regardless of length.
const tokenDigest = createHash('sha256').update(config.token).digest()
// platformToolsTokenMatches checks the per-session run-tool bearer (#1392),
// constant-time like the daemon token: the stated attacker is another
// process inside the VM.
function platformToolsTokenMatches(s, presented) {
  if (!s.platformToolsToken || !presented) return false
  return timingSafeEqual(
    createHash('sha256').update(presented).digest(),
    createHash('sha256').update(s.platformToolsToken).digest(),
  )
}

function tokenMatches(presented) {
  if (typeof presented !== 'string' || presented === '') return false
  return timingSafeEqual(createHash('sha256').update(presented).digest(), tokenDigest)
}

async function persist(s) {
  if (s.transcript) await s.transcript.save()
  else await syncToDisk()
}

// ---- session ----------------------------------------------------------------------

var session = null
// True while an async startSession() is in flight — the second half of the
// one-session-at-a-time invariant now that create awaits (#1063).
let creating = false

function isDone(s) {
  return s.state === 'ended' || s.state === 'error'
}

// extra fields ride the status payload (#1251: the claude driver stamps
// background_tasks on idle flips so the CP can defer run completion). The
// same-state suppression is unchanged — a count change without a state change
// is the driver's drain re-emit, not a setState.
function setState(s, state, extra = {}) {
  if (isDone(s)) return
  // Start before the working status so the complete provider stream carries
  // one ID. A same-state working call with no active ID is a new turn racing
  // an interrupt; it must still open a boundary.
  if (state === 'working' && !s.pusher.turns.activeTurnId) s.pusher.beginTurn(s.harness, s.isolatedInput?.origin)
  if (state === 'idle' && s.pusher.turns.activeTurnId) s.pusher.completeTurn('completed')
  if (s.state === state) return
  s.state = state
  if (state === 'idle') s.idleSince = Date.now()
  s.pusher.emit('session.status', { state, ...extra })
  if (state === 'idle') releaseIsolatedInput(s)
}

// Keep steering messages outside pi's follow-up queue until the whole
// isolated turn (including an abort and its late SDK events) has drained.
// The ordinary set-up queue already handles a sharing change in the meantime.
function releaseIsolatedInput(s) {
  if (!s.isolatedInput || s.state !== 'idle' || isTurnDraining(s)) return
  s.isolatedInput = null
  if (!s.ending && !inputHeld(s)) replayHeld(s)
}

// Rotate a provider-native CLI turn without manufacturing an idle edge. The
// Claude SDK can eagerly consume the next prompt while the prior result is
// waiting for sync(1); the session remains working, but the canonical turn
// boundary still has to advance.
function rotateTurn(s) {
  s.pusher.rotateTurn(s.harness)
}

function isTurnDraining(s) {
  return s.pusher.isTurnDraining()
}

// Resolve every outstanding permission request as a deny. Without this, a
// session ended (or a daemon shut down) while an approval is pending can
// never finish its turn — the SDK keeps the tool call paused on our promise.
function cancelPendingPermissions(s, message) {
  for (const [requestId, p] of s.pending) {
    s.pending.delete(requestId)
    s.pusher.emit('permission.decision', permissionDecisionPayload(requestId, { behavior: 'cancel', message }))
    p.resolve({ behavior: 'deny', message, interrupt: false })
  }
}

// A connector tool escalates (pauses for a human) when the run's policy lists
// its MCP server slug (#731). Tool names surface as mcp__<slug>__<tool>; some
// SDK builds also emit a bare mcp__<slug> — match both.
function isEscalatedTool(toolName, escalateServers) {
  if (!Array.isArray(escalateServers)) return false
  for (const slug of escalateServers) {
    if (toolName === `mcp__${slug}` || toolName.startsWith(`mcp__${slug}__`)) return true
  }
  return false
}

// After a permission or park resolves, drop 'blocked' back to 'working' once
// nothing is outstanding and the turn is still live — the SDK resumes the
// paused tool call(s). setState no-ops if the session already moved on.
function resumeIfUnblocked(s) {
  if (s.state === 'blocked' && s.pending.size === 0 && s.parks.size === 0 && !isDone(s)) {
    setState(s, 'working')
  }
}

// ---- platform tool parks (#803) ---------------------------------------------
//
// A platform tool (sleep, sleep_until, wait_for_task) blocks its turn on a
// promise and emits a typed park.request; the control plane records it, the
// VM idle-suspends (the snapshot preserves this promise), and the control
// plane resolves it via POST /parks/{id}/resolve: the park-wake sweep at the
// deadline, and for a task park (#1911) also when its task finishes or asks
// a question. resultText renders the tool result the blocked call returns
// on wake.

function parkTurn(s, kind, payload, deadline, resultText) {
  // The run tools validate before parking; this is the mechanism's own
  // guard (#1493) so no other caller can park past the cap or in the past.
  const bad = parkDeadlineError(deadline, MAX_SLEEP_SECONDS)
  if (bad) throw new Error(bad)
  const parkId = randomUUID()
  s.pusher.emit('park.request', {
    park_id: parkId,
    kind,
    ...(deadline ? { deadline } : {}),
    payload,
  })
  setState(s, 'blocked')
  return new Promise((resolve) => {
    s.parks.set(parkId, { resolve, kind, deadline: deadline || null, ts: Date.now(), resultText })
  })
}

function resolvePark(s, parkId, message, finalText) {
  const p = s.parks.get(parkId)
  if (!p) return false
  s.parks.delete(parkId)
  s.pusher.emit('park.resolved', { park_id: parkId, resolution: message || '' })
  p.resolve({ content: [{ type: 'text', text: finalText ?? p.resultText(message) }] })
  resumeIfUnblocked(s)
  return true
}

// Resolve every outstanding park (or only those of kinds) with an ABORT
// result. Mirrors cancelPendingPermissions: an ended/interrupted session must
// never leave the SDK waiting on a promise nobody will resolve — but unlike a
// normal wake, the returned text says why it ended, in each kind's words
// (parkCancellation): a sleep is told to wrap up, not to continue, since in
// bypassPermissions nothing else stops the resumed turn from doing more work
// after the end was requested; a task wait is told its task goes on and the
// result comes later. reason is bare ('interrupted', 'session ended', …).
function cancelPendingParks(s, reason, kinds = null) {
  for (const c of parkCancellations(s.parks, reason, kinds)) {
    resolvePark(s, c.parkId, c.resolution, c.text)
  }
}

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

// startSession builds the harness-neutral session record and hands the
// harness half to a driver (#1063). Async because the pi SDK's session
// creation is async; handleCreate guards the await window with `creating`.
async function startSession(spec) {
  const s = {
    id: spec.session_id,
    state: 'starting',
    // Unknown non-empty values were already refused by handleCreate (the only
    // caller); empty means claude, the harness that predates the field.
    harness: spec.harness || 'claude',
    sdkSessionId: spec.resume_sdk_session_id || null,
    pending: new Map(), // request_id -> {resolve, toolName, input, ts}
    parks: new Map(), // park_id -> {resolve, kind, deadline, ts, resultText} (#803)
    backgroundTasks: createTaskLedger(), // #1251/#1712; the claude driver replaces it per CLI process
    // While the home volume is still seeding, the stub driver queues prompt
    // strings. Keep the visible user message in lockstep and emit it only
    // when the real driver opens the canonical turn after seeding.
    deferredMessages: [],
    // Shell calls do not start model turns. Their structured, durable
    // message.context events are also rendered into this queue and appended
    // to the next real user/command prompt so every harness sees the operator
    // injection in conversation context.
    pendingContexts: [],
    // The control plane's message ids lately taken (#1910): one sent again
    // after an unclear answer is dropped.
    messageIds: new RecentIds(),
    canceledMemberInputs: new RecentIds(),
    isolatedInput: null,
    // 'command' spans a synchronous slash-command turn; 'shell' spans the
    // immediate subprocess. Both exclude message/command/shell admission so
    // output and turn boundaries cannot interleave ambiguously.
    controlBusy: null,
    pusher: new EventPusher(spec.callback_url, spec.session_id, { broker, log, onStopped: (reason) => endUndeliverable(s, reason), onEnd: tellFront }),
    lastResult: null,
    ending: false,
    // When the session was asked to end, and the timer that stops a harness
    // still running once the turn is over (session-end.mjs).
    endingSince: 0,
    endTimer: null,
    forceEnding: false,
    driver: null,
    // Retained for model changes and seed-deferred driver construction.
    spec,
    // A live set-up change (#2004): the one pending, the input held for it,
    // and whose input it still takes (keep_held_from). swapping spans the
    // harness restart; helpers rebuild the driver then.
    setup: null,
    swapping: false,
    swappingSetupId: null,
    appliedSetupId: null,
    setupTimer: null,
    held: [],
    // The member a set-up's keep_held_from named: the chat taken back is
    // theirs alone from then on, so no one else's message reaches it for the
    // rest of the session (a later set-up replaces it). answersFrom is who
    // alone allows what the old set-up's turn asks while a swap is in flight.
    authorFilter: '',
    answersFrom: '',
    helpers: null,
    // When the session last went idle: a swap waiting on background work
    // lets the idle settle first (#2004, #1613).
    idleSince: 0,
    // Until when (ms) a call keeps the process (handleStay).
    stayUntil: 0,
    // The conversation, for a session without a computer (#2474).
    transcript: null,
  }

  // The shared machinery drivers reach back into. Passed explicitly so the
  // driver modules stay import-cycle-free and unit-testable.
  const helpers = {
    log,
    // What a driver awaits before it reports something finished: the disk in
    // an agent's VM, the control plane's copy of the conversation without one.
    syncToDisk: () => persist(s),
    transcript: null,
    setState,
    rotateTurn,
    isTurnDraining,
    isDone,
    textResult,
    parkTurn,
    cancelPendingPermissions,
    resumeIfUnblocked,
    isEscalatedTool,
    // Only the session's gateway connectors, before any image servers were
    // merged in. Drivers need the names, never the upstream URLs.
    connectorServers: new Set(broker.connectors.keys()),
    VERSION,
    MAX_SLEEP_SECONDS,
    // The codex ChatGPT login, kept current by the control plane (#2328).
    codexLogin: codexLoginClient(broker, spec),
  }
  s.helpers = helpers
  if (HOSTED) await openHostedSession(s, spec, helpers)

  // Seed gate (#1136): a harness must never construct against a half-seeded
  // $HOME — construction already reads it (the pi SDK loads ~/.pi settings)
  // and the spawned harness reads far more. The common case (volume seeded
  // long ago) costs a single readdir. A FAILED seed refuses the create
  // outright with the cause; an in-progress seed accepts the session and
  // defers construction+spawn, so the control plane's create call — and the
  // 20s readiness budget behind it (#715) — never waits on the copy.
  const seed = await seedState()
  if (seed === 'failed') {
    log(`refusing session ${s.id}: ${SEED_FAILED_MESSAGE}`)
    const e = new Error(SEED_FAILED_MESSAGE)
    e.status = 503
    throw e
  }
  if (seed === 'seeding') {
    const queued = []
    s.driver = pendingSeedDriver(s, spec, queued)
    session = s
    emitStarted(s, spec)
    log(`session ${s.id}: home volume still seeding; deferring harness start`)
    void deferStartUntilSeeded(s, spec, helpers, queued)
    return s
  }

  // Publish to the global `session` only once the driver has constructed
  // successfully: a throw here (option validation, model resolution, spawn
  // setup) must not leave a half-initialized, never-done session bricking
  // every future create.
  try {
    s.driver = await constructDriver(s, spec, helpers)
  } catch (err) {
    s.state = 'error'
    log(`session ${s.id} failed to start: ${err?.stack || err}`)
    // The answer to the create says it. A hosted session (#2474) only failed to
    // go on in this process: the event would end it for good.
    if (!HOSTED) s.pusher.emit('session.error', { message: String(err?.message || err) })
    s.pusher.drain(3000) // fire-and-forget: deliver the error, then stop
    const e = new Error(`failed to start session: ${err?.message || err}`)
    e.status = err?.status || 502
    throw e
  }
  session = s
  s.state = 'idle'
  s.idleSince = Date.now()
  // The same session going on in a new process (#2474): it started and
  // announced itself long ago, and its clients saw that.
  if (spec.hosted?.continued) return s
  emitStarted(s, spec)

  s.driver.start()
  return s
}

// openHostedSession gives a session without a computer (#2474) what a volume
// and the VM's init give any other: the model catalog pi reads, and the
// conversation so far. The event numbering goes on where the control plane
// says, since the process before this one is gone with its counter.
async function openHostedSession(s, spec, helpers) {
  const agentDir = pathResolve(process.env.HOME, '.pi/agent')
  await mkdir(agentDir, { recursive: true })
  await writeFile(pathResolve(agentDir, 'models.json'), spec.hosted.pi_models, { mode: 0o600 })
  if (Number.isSafeInteger(spec.hosted.start_seq) && spec.hosted.start_seq > 0) s.pusher.seq = spec.hosted.start_seq
  s.transcript = new Transcript({
    url: spec.hosted.transcript_url,
    sessionId: s.id,
    broker,
    log,
    // Nothing said from here on would be there for the next process.
    onLost: () => void release('the conversation is no longer here'),
  })
  if (spec.resume_sdk_session_id) await s.transcript.load()
  helpers.transcript = s.transcript
}

function emitStarted(s, spec) {
  s.pusher.emit('session.started', {
    session_id: s.id,
    harness: s.harness,
    model: spec.model || null,
    effort: spec.effort || null,
    permission_mode: spec.permission_mode || 'bypassPermissions',
    resumed_from: spec.resume_sdk_session_id || null,
    durable_user_messages: true,
    daemon_version: VERSION,
  })
}

// pendingSeedDriver stands in for the real driver while the home volume is
// still seeding: it accepts and queues messages (replayed once the real
// harness spawns), applies mode changes to the spec the real driver will
// construct from, and lets end/shutdown finish a session whose harness never
// existed. State stays 'starting' throughout — the truth.
function pendingSeedDriver(s, spec, queued) {
  return {
    harness: s.harness,
    start() {},
    queueMessage(text, id) {
      if (s.ending) return false
      queued.push({ text, id })
      return true
    },
    async interrupt() {}, // nothing is running yet
    async setPermissionMode(mode) {
      // Mirror the real driver's validation, whichever harness this is:
      // accepting a mode here that deferred construction will reject would
      // 200 the request and then kill the whole session — a fatal error for
      // what is a clean 400 on a running session. The per-harness sets come
      // from the registry, which takes them from the driver modules
      // themselves, so this stub cannot drift from what construction
      // enforces (it did for codex, #1160 review).
      const modes = DRIVERS[s.harness].modes
      if (modes && !modes.has(mode)) {
        throw unsupportedPermissionMode(s.harness, mode)
      }
      spec.permission_mode = mode
    },
    beginEnd() {
      endNeverStartedSession(s)
    },
    async shutdownStop() {
      endNeverStartedSession(s)
    },
  }
}

// The control plane's finalization (EndAgentSession, run finalize, workspace
// release, SSE done) hangs off the session.ended EVENT — session.status
// carrying state 'ended' is deliberately ignored there. A session whose
// harness never spawned must end the way the drivers do or the CP row stays
// live and the VM lingers until idle-suspend.
function endNeverStartedSession(s) {
  if (isDone(s)) return
  s.state = 'ended'
  s.pusher.emit('session.ended', { sdk_session_id: s.sdkSessionId, last_result: s.lastResult })
}

// constructDriver is the ONE harness dispatch. Both construction sites — the
// immediate path and the post-seed deferred path — go through it, because they
// drifted once and the drift was silent: the deferred twin still branched
// pi-or-claude after #1088 added codex, so every codex session that hit the
// seed gate (i.e. every fresh workspace, i.e. every unkeyed run) built a CLAUDE
// driver while `session.started` reported `harness: codex`. The symptom reached
// the user as an OpenAI model id rejected by Anthropic with 404
// model_not_found. The registry table (not an if-chain) is what keeps a fourth
// harness from repeating it: a harness cannot be accepted without a construct.
async function constructDriver(s, spec, helpers) {
  const driver = await DRIVERS[s.harness].construct(s, spec, helpers)
  // The front takes a tool call to the session whose bearer it carries: it
  // has to know the bearer before a turn can use it.
  if (!HOSTED && process.connected && s.platformToolsToken) await new Promise((r) => process.send({ bearer: s.platformToolsToken }, r))
  return driver
}

async function deferStartUntilSeeded(s, spec, helpers, queued) {
  const st = await waitSeedClear({ cancelled: () => session !== s || isDone(s) || shuttingDown })
  if (session !== s || isDone(s)) return
  if (st !== 'clear') {
    const msg = st === 'failed'
      ? SEED_FAILED_MESSAGE
      : `workspace home volume still seeding after ${SEED_WAIT_MAX_MS / 1000}s — not starting the harness; check the VM console log`
    log(`session ${s.id}: ${msg}`)
    s.state = 'error'
    s.pusher.emit('session.error', { message: msg })
    return
  }
  try {
    s.driver = await constructDriver(s, spec, helpers)
  } catch (err) {
    // An End that landed inside the construction await already went terminal
    // via the stub — don't overwrite 'ended' with 'error' for a session the
    // user closed on purpose.
    if (isDone(s)) return
    s.state = 'error'
    log(`session ${s.id} failed to start after seed wait: ${err?.stack || err}`)
    s.pusher.emit('session.error', { message: String(err?.message || err) })
    return
  }
  if (isDone(s)) {
    // Ended while pi's async construction was in flight: the freshly built
    // harness (SDK session, bridged MCP clients) was never started and nobody
    // else will tear it down.
    try {
      await s.driver.shutdownStop()
    } catch {
      // best-effort
    }
    return
  }
  setState(s, 'idle')
  s.driver.start()
  for (const { text, id } of queued.splice(0)) {
    s.driver.queueMessage(text, id)
    emitUserMessage(s, s.deferredMessages.shift() || { text, attachments: [] })
  }
}

function snapshot(s) {
  return {
    session_id: s.id,
    state: s.state,
    harness: s.harness,
    sdk_session_id: s.sdkSessionId,
    pending_permissions: [...s.pending.entries()].map(([id, p]) => ({
      request_id: id,
      tool_name: p.toolName,
      requested_at: new Date(p.ts).toISOString(),
    })),
    pending_parks: [...s.parks.entries()].map(([id, p]) => ({
      park_id: id,
      kind: p.kind,
      deadline: p.deadline,
      requested_at: new Date(p.ts).toISOString(),
    })),
    last_seq: s.pusher.seq,
    queued_events: s.pusher.queue.length,
    last_result: s.lastResult,
    background_tasks: countBackgroundTasks(s.backgroundTasks),
    active_turn_id: s.pusher.turns.activeTurnId,
    // A set-up change in flight (#2004), and the input held for it.
    setup_pending: inputHeld(s),
    held_messages: s.held.length,
    // What else would be lost with the session although no turn runs (#2860):
    // a shell command or compaction under way, and shell output that waits to
    // go along with the next prompt.
    control: s.controlBusy ?? '',
    pending_contexts: s.pendingContexts.length,
  }
}

// ---- HTTP API ----------------------------------------------------------------------

async function readBody(req) {
  const raw = await readRaw(req)
  // The process may have begun to end while the body arrived; nothing is
  // taken that it won't work on.
  if (releasing) throw Object.assign(new Error('this process is ending'), { status: 410 })
  return parseBody(raw)
}

function send(res, status, obj) {
  const answer = () => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(obj))
  }
  // On a session host an answer waits for the rest of its request, which may
  // still be on its way through the supervisor.
  if (!HOSTED || res.req.complete || res.req.destroyed) return answer()
  finished(res.req.resume(), answer)
}

async function handleCreate(req, res) {
  const spec = await readBody(req)
  checkCreate(spec, { modes: HARNESS_MODES, hosted: Boolean(HOSTED) })
  // One session and no second, also once it is finished: what a harness leaves
  // in a process (its environment, above all) is never another session's.
  if (creating || session) {
    return send(res, 409, { error: 'a session is already active', active_session: session && !isDone(session) ? session.id : null })
  }
  // startSession awaits (the pi SDK's create is async): `creating` closes the
  // window where a concurrent create would also pass the active-session check.
  creating = true
  let s
  try {
    // Image-declared servers (#1676) merge AFTER activation: the broker
    // proxies only platform URLs, and a local stdio server has no bearer.
    // Read per create: a handful of small files, and tests point ZWRM_MCP_DIR elsewhere.
    const active = await broker.activate(spec)
    s = await startSession(HOSTED ? active : withImageServers(active, await loadImageMCPServers(process.env.ZWRM_MCP_DIR || undefined, log), log))
  } catch (err) {
    broker.deactivate(spec.session_id)
    throw err
  } finally {
    creating = false
  }
  send(res, 201, { session_id: s.id, state: s.state })
}

// Dedicated endpoints make this fail closed on an older daemon. The source
// comes from the authenticated route, never from a chat message's content.
function reserveMemberTurn(s, source, body, input) {
  requireIdle(s, 'starting a voice or deferred message')
  if (s.ending || inputHeld(s) || isTurnDraining(s) || s.isolatedInput || s.pusher.turns.activeTurnId) {
    throw Object.assign(new Error('session is not ready for a new turn'), { status: 409 })
  }
  if (s.harness !== 'pi' || !s.spec.interactive || !input.authorId || input.platform || body.attribute_author ||
      s.spec.instructions_scope?.split(';')[0] !== `member:${input.authorId}`) {
    throw badRequest('voice and deferred messages require the owner of a private pi chat')
  }
  if (source === 'voice' && (input.visible.attachments.length || (body.voice_brief != null && typeof body.voice_brief !== 'string'))) {
    throw badRequest('invalid spoken message')
  }
  s.isolatedInput = { origin: { source, message_id: input.messageId }, brief: body.voice_brief }
}

async function handleMessage(req, res, s, source = '') {
  const body = await readBody(req)
  // Meant for the process that may have it already, and this one took its place
  // (#2877): it doesn't know what that one took. 412, since a 410 would have it sent
  // again.
  if (body.process && body.process !== PROCESS) return send(res, 412, { error: 'another process runs this session now' })
  // A message the control plane sends itself (#1910) carries a kind and no
  // author, and an id so that one sent again is taken once.
  const platform = body.source === 'platform' ? (typeof body.platform_kind === 'string' && body.platform_kind.trim() ? body.platform_kind.trim() : 'message') : ''
  const messageId = cleanMessageId(body.message_id)
  if (source && (!messageId || body.message_id !== messageId)) throw badRequest('invalid message_id')
  if (source && s.canceledMemberInputs.has(messageId)) return send(res, 409, { error: 'message canceled' })
  if (messageId && s.messageIds.has(messageId)) return send(res, 202, { queued: true, duplicate: true })
  // Who is speaking (shared chats, #1784): stamped on the durable user
  // message for every viewer, and led into the prompt only when the control
  // plane asks (attribute_author), so a private chat's transcript stays plain.
  const author = platform ? null : cleanAuthor(body.author)
  // What the platform says at the start of a conversation (#2785) goes to the
  // harness as it is set up now. A message held for a new set-up (#2004), or
  // spoken, goes without, and so do others taken while it is. The answer says
  // where it was placed (start_placed); otherwise the control plane sends it
  // with the next message.
  const start = source || s.isolatedInput || inputHeld(s) ? '' : body.start
  let prepared
  try {
    const attributed = body.attribute_author === true
    prepared = prepareMessage(body.text, body.attachments, {
      start,
      // Part of this message, so it goes along wherever the message does, also
      // when that waits.
      about: source === 'voice' ? '' : body.about,
      attributed,
      speaker: attributed ? author : null,
      turnTime: body.turn_time,
      platform,
      stored: Boolean(HOSTED),
    })
  } catch (err) {
    throw badRequest(err.message)
  }
  // Where the person wrote it, for whoever reads the chat (#2786).
  const via = platform || source ? '' : cleanVia(body.via)
  const visibleMessage = {
    text: prepared.text,
    attachments: prepared.attachments,
    ...(author ? { author } : {}),
    ...(platform ? { source: 'platform', platform_kind: platform } : {}),
    ...(source ? { source } : {}),
    ...(via ? { via } : {}),
    ...(messageId ? { message_id: messageId } : {}),
  }
  const input = { prompt: prepared.prompt, visible: visibleMessage, authorId: author?.id || '', platform: Boolean(platform), messageId }
  // A chat taken back is its member's alone (#2004): a message the control
  // plane authorized just before goes nowhere, pending set-up or not.
  if (!keepsInput(s.authorFilter, input)) return send(res, 409, { error: UNDELIVERED_MESSAGE, state: s.state })
  // The chat's sharing is changing (#2004): what is said now is for the
  // harness on the new set-up, not the one still running.
  if (source) reserveMemberTurn(s, source, body, input)
  else if (s.isolatedInput) return holdMessage(res, s, input)
  if (inputHeld(s)) return holdMessage(res, s, input)
  requireNotBusy(s)
  const pendingCount = s.pendingContexts.length
  const prompt = pendingCount > 0
    ? `${prepared.prompt}\n\n${s.pendingContexts.slice(0, pendingCount).join('\n\n')}`
    : prepared.prompt
  let accepted = false
  try {
    accepted = !isDone(s) && s.driver.queueMessage(prompt, messageId)
  } finally {
    // Model resolution may reject an isolated turn before it starts.
    if (source && !accepted) s.isolatedInput = null
  }
  if (!accepted) {
    return send(res, 409, { error: 'session is not accepting messages', state: s.state })
  }
  if (pendingCount > 0) s.pendingContexts.splice(0, pendingCount)
  s.messageIds.add(messageId)
  if (s.state === 'starting') s.deferredMessages.push(visibleMessage)
  else emitUserMessage(s, visibleMessage)
  // A member spoke while the turn waits for a task (#1911): the wait ends
  // so the turn can answer them, and the task's result comes later as a
  // platform message. Only once the message is taken, and never for the
  // control plane's own messages (a task result is one); a sleep is the
  // run's own plan and stays.
  if (!platform) cancelPendingParks(s, NEW_MESSAGE, NEW_MESSAGE_CANCELS)
  send(res, 202, { queued: true, ...(prepared.started ? { start_placed: true } : {}) })
}

// A call goes on between what is said in it (#2877): while its control plane says so
// again and again, the process of a conversation without a computer isn't ended for being
// idle. Every one of these runs out by itself, so a call nobody hears of any more keeps
// nothing up. On an agent's own computer it changes nothing.
const MAX_STAY_SECONDS = 120
async function handleStay(req, res, s) {
  const { seconds } = await readBody(req)
  if (typeof seconds !== 'number' || !(seconds >= 0)) throw badRequest('seconds must be a number')
  s.stayUntil = Date.now() + Math.min(seconds, MAX_STAY_SECONDS) * 1000
  send(res, 200, { ok: true })
}

async function handleCommands(res, s) {
  if (isDone(s)) return send(res, 409, { error: 'session is finished', state: s.state })
  if (s.state === 'starting') return send(res, 409, { error: 'session is still starting', state: s.state })
  if (!supportsCommandDriver(s.driver)) {
    throw badRequest(`commands are not supported by the ${s.harness} harness`)
  }
  const commands = await s.driver.listCommands()
  send(res, 200, { commands })
}

async function handleCommand(req, res, s) {
  const body = await readBody(req)
  let command
  try {
    command = normalizeCommandName(body.command)
  } catch (err) {
    throw badRequest(err.message)
  }
  if (body.arguments != null && typeof body.arguments !== 'string') {
    throw badRequest('arguments must be a string')
  }
  if (body.model != null && typeof body.model !== 'string') {
    throw badRequest('model must be a string')
  }
  const model = body.model?.trim() || ''
  refuseWhileSwitching(s)
  requireIdle(s, 'invoking a command')
  if (!supportsCommandDriver(s.driver)) {
    throw badRequest(`commands are not supported by the ${s.harness} harness`)
  }

  // The reservation outlives this request: a command is a whole turn, and
  // the driver releases it when that turn ends (hold). A driver that does
  // not take the prompt returns null, which withControl releases.
  const pendingCount = s.pendingContexts.length
  const queued = await withControl(s, 'command', () => s.driver.invokeCommand({
    command,
    arguments: body.arguments || '',
    model,
    pendingContext: s.pendingContexts.slice(0, pendingCount),
  }), { hold: true })
  if (!queued) {
    return send(res, 409, { error: 'session is not accepting commands', state: s.state })
  }
  if (pendingCount > 0) s.pendingContexts.splice(0, pendingCount)
  emitUserMessage(s, {
    text: queued.visible,
    attachments: [],
    source: 'command',
    command,
    arguments: body.arguments || '',
    ...(model ? { model } : {}),
  })
  send(res, 202, { queued: true })
}

async function handleShell(req, res, s) {
  const body = await readBody(req)
  if (typeof body.command !== 'string' || body.command.trim() === '') {
    throw badRequest('missing command')
  }
  if (body.command.includes('\0')) throw badRequest('command contains a NUL byte')
  // Deliberate policy for #1429: never interleave an operator subprocess with
  // a live model turn (or another control call). Clients retry once idle.
  refuseWhileSwitching(s)
  requireIdle(s, 'running a shell command')
  // Shell output waits for the next real turn. Bound that deferred prompt so
  // repeated automation cannot build an unbounded in-memory/model input while
  // the session stays idle. Existing durable events remain readable; the
  // caller must send a turn before adding more model context.
  const pendingBytes = s.pendingContexts.reduce((total, value) => total + Buffer.byteLength(value), 0)
  if (s.pendingContexts.length >= 8 || pendingBytes >= MAX_SHELL_OUTPUT_BYTES) {
    return send(res, 409, { error: 'send a session turn before adding more shell context', state: s.state })
  }

  // Reserved for the subprocess only. The context is queued synchronously
  // on release, so the next admitted turn — even one that enters during the
  // disk sync below — carries it; the sync still precedes the 200.
  const result = await withControl(s, 'shell', () => executeShellCommand(body.command, {
    cwd: s.spec.cwd || process.env.HOME || '/home/agent',
    env: { ...process.env, ...(s.spec.env || {}) },
  }))
  const context = shellContext(result)
  s.pendingContexts.push(context.prompt)
  // Explicit null keeps this operator action outside canonical model turns.
  // It is durable (no ephemeral flag), and the next admitted turn consumes
  // the marked prompt rendering above.
  s.pusher.emit('message.context', context.event, { turnId: null })
  await persist(s)
  send(res, 200, result)
}

function emitUserMessage(s, message) {
  s.pusher.beginTurn(s.harness, s.isolatedInput?.origin)
  // Keep the existing event name for rolling-deploy compatibility: older
  // dashboards ignore the new text field while continuing to render files.
  s.pusher.emit('message.context', message)
}

async function handleMemberInterrupt(req, res, s, source) {
  const body = await readBody(req)
  if (!body.message_id || cleanMessageId(body.message_id) !== body.message_id) throw badRequest('invalid message_id')
  // An interrupt may overtake a delayed admission whose response was lost.
  // Fence the ID before checking which turn is currently running.
  if (!s.messageIds.has(body.message_id)) s.canceledMemberInputs.add(body.message_id)
  const origin = s.isolatedInput?.origin
  if (origin?.source !== source || origin.message_id !== body.message_id || !s.pusher.turns.activeTurnId) {
    return send(res, 202, { interrupted: false })
  }
  return handleInterrupt(res, s)
}

// startInterrupt closes the turn under way and names the messages that end with
// it (#2786): the one being answered and any queued behind it. None of them runs
// later, so this is their outcome.
function startInterrupt(s) {
  return s.pusher.startDrainingTurn('interrupted', s.driver.cancelInputs?.() ?? [])
}

async function handleInterrupt(res, s) {
  if (s.isolatedInput && isTurnDraining(s)) return send(res, 202, { interrupted: false })
  // Parks have no SDK abort signal (unlike canUseTool promises): resolve them
  // before interrupting so the aborted turn is never left waiting on one.
  cancelPendingParks(s, 'interrupted')
  // Close immediately so a message accepted while the driver interrupt is
  // awaiting can open a distinct canonical turn instead of being mislabeled
  // as steering the cancelled one.
  const drainingTurnId = startInterrupt(s)
  try {
    await s.driver.interrupt()
  } finally {
    s.pusher.finishDrainingTurn(drainingTurnId)
    releaseIsolatedInput(s)
  }
  send(res, 202, { interrupted: true })
}

async function handlePermission(req, res, s, requestId) {
  const body = await readBody(req)
  if (body.behavior !== 'allow' && body.behavior !== 'deny') {
    throw badRequest('behavior must be "allow" or "deny"')
  }
  const p = s.pending.get(requestId)
  if (!p) return send(res, 404, { error: 'no pending permission request' })
  // A question (#1559) is answered, not merely allowed: an approval whose
  // answers resolve to nothing is refused here, before the decision is
  // recorded, so the timeline never shows "allowed" for a question the
  // harness would have to refuse (every driver still guards for itself).
  if (body.behavior === 'allow' && p.kind === 'question' && !answeredQuestions(p.input, body.updated_input?.answers)) {
    throw badRequest('a question needs answers: updated_input.answers keyed by question id (a string, or an array of labels for multiSelect)')
  }
  // The turn asking still runs on the old set-up while a sharing change is
  // in flight (#2004): only the member it was set up for allows or answers.
  if (!mayDecide(s.answersFrom, body.behavior, cleanAuthor(body.decided_by))) {
    return send(res, 409, { error: OWNER_ANSWERS_MESSAGE, state: s.state })
  }
  // Anyone may refuse, but only that member says why: a refusal's message
  // reaches the model like an answer.
  if (s.answersFrom && cleanAuthor(body.decided_by)?.id !== s.answersFrom) delete body.message
  s.pending.delete(requestId)
  // Whose answer or approval it was (#1784): the other members of a shared
  // chat see it on the decision, so a resolved prompt is not a mystery to
  // them. Bounded here, before the decision is built from the body.
  body.decided_by = cleanAuthor(body.decided_by)
  // The recorded decision is the applied one: an updated_input ignored for a
  // truncated request (#1631) is not in the timeline either.
  const decision = decisionForRequest(p, body, s.pusher.truncatedPermissionRequests.delete(requestId))
  if (decision !== body) log(`session ${s.id}: ignoring updated_input for permission ${requestId}: its request went out truncated`)
  s.pusher.emit('permission.decision', permissionDecisionPayload(requestId, decision))
  p.resolve(
    decision.behavior === 'allow'
      ? { behavior: 'allow', updatedInput: decision.updated_input ?? p.input }
      : { behavior: 'deny', message: decision.message || 'denied by user', interrupt: false },
  )
  // The turn resumes once the last outstanding approval clears: blocked ->
  // working, which the CP reads as the run leaving needs_attention (#731).
  resumeIfUnblocked(s)
  send(res, 200, { decided: body.behavior })
}

async function handleParkResolve(req, res, s, parkId) {
  const body = await readBody(req)
  if (!resolvePark(s, parkId, typeof body.message === 'string' ? body.message : '')) {
    return send(res, 404, { error: 'no pending park' })
  }
  send(res, 200, { resolved: true })
}

// Model switch (#1552, the 'model-switch' cap): re-point the session at
// another model and/or effort for every later turn. Between turns only —
// claude's setModel is a turn-boundary operation and codex/opencode read the
// spec when they open a turn, so applying mid-turn would land at an
// unpredictable point of the conversation. The spec is mutated in place (the
// drivers close over the same object) and the
// switch is recorded durably so the timeline shows where the model moved.
async function handleModel(req, res, s) {
  const body = await readBody(req)
  if (body.model != null && typeof body.model !== 'string') throw badRequest('model must be a string')
  if (body.effort != null && typeof body.effort !== 'string') throw badRequest('effort must be a string')
  const model = (body.model ?? '').trim()
  const effort = (body.effort ?? '').trim()
  if (!model && !effort) throw badRequest('missing model or effort')
  refuseWhileSwitching(s)
  requireIdle(s, 'switching the model')
  if (!supportsModelSwitchDriver(s.driver)) {
    throw badRequest(`model switching is not supported by the ${s.harness} harness`)
  }
  const previous = { model: s.spec.model || '', effort: s.spec.effort || '' }
  const next = { model: model || previous.model, effort: effort || previous.effort }
  // Reserved across the driver's await: a message entering while claude's
  // setModel is in flight would open a turn on an undefined model. The
  // driver gets only what the caller changed (empty = keep) and owns the
  // spec mutation — it is what reads spec.model on the next turn — so a
  // driver that accepts the call has applied it.
  await withControl(s, 'model', () => s.driver.setModel({ model, effort }))
  log(`session ${s.id}: model ${previous.model || '(default)'} -> ${next.model || '(default)'}, effort ${previous.effort || '(default)'} -> ${next.effort || '(default)'}`)
  s.pusher.emit('session.model_changed', {
    model: next.model,
    effort: next.effort,
    previous_model: previous.model,
    previous_effort: previous.effort,
  })
  send(res, 200, next)
}

// Context compaction (#1553, the 'compact' cap): have the harness summarize
// the conversation so far into a shorter context, between turns only. It is
// a held control reservation, not a turn: no turn.started, messages 409
// while it runs. The driver is the one writer of the record: it emits
// context.compacted from its harness's own signal, outside any turn, with
// the trigger it knows (manual here, 'auto' for the harness's own
// compactions) and the counts where the harness measures them, and resolves
// with that payload; this route syncs it to disk and answers with it.
const MAX_COMPACT_INSTRUCTIONS = 4096
async function handleCompact(req, res, s) {
  const body = await readBody(req)
  if (body.instructions != null && typeof body.instructions !== 'string') throw badRequest('instructions must be a string')
  const instructions = (body.instructions ?? '').trim()
  if (instructions.length > MAX_COMPACT_INSTRUCTIONS) throw badRequest(`instructions are too long (max ${MAX_COMPACT_INSTRUCTIONS} characters)`)
  refuseWhileSwitching(s)
  requireIdle(s, 'compacting the context')
  if (!supportsCompactDriver(s.driver)) {
    throw badRequest(`context compaction is not supported by the ${s.harness} harness`)
  }
  const payload = await withControl(s, 'compact', () => s.driver.compact({ instructions }))
  log(`session ${s.id}: context compacted (${payload.pre_tokens ?? '?'} -> ${payload.post_tokens ?? '?'} tokens)`)
  // Durable before the 200, like the shell context.
  await persist(s)
  send(res, 200, payload)
}

// Deliberately outside the between-turns gate (requireIdle/withControl): a
// mode change is how a user unblocks a turn waiting on a permission — and a
// command turn holds the control reservation until it ends, so gating here
// would lock Ask/Bypass for the length of every /command. Every driver's
// setPermissionMode covers the in-flight turn. The dispatch test pins this.
async function handleMode(req, res, s) {
  const body = await readBody(req)
  if (!PERMISSION_MODES.has(body.mode)) throw badRequest(`invalid mode ${body.mode}`)
  if (isDone(s)) return send(res, 409, { error: 'session is finished', state: s.state })
  // While the chat's sharing changes (#2004) the mode waits: mid-swap it
  // would reach neither harness, and before it a switch to skip approvals
  // would approve, for anyone, what the turn still on the old set-up asks.
  if (inputHeld(s)) throw switchingConflict(s)
  await s.driver.setPermissionMode(body.mode)
  // A harness rebuilt for a set-up change (#2004) starts in the mode the
  // session is in, not the one it was created with.
  s.spec.permission_mode = body.mode
  s.pusher.emit('session.status', { permission_mode: body.mode })
  send(res, 200, { mode: body.mode })
}

// A rule saved while a chat is live (#2135): the tools that ask from here on,
// read at each call. A driver whose harness must move to hear them is told.
async function handleAskTools(req, res, s) {
  const body = await readBody(req)
  if (!Array.isArray(body.tools) || body.tools.some((t) => typeof t !== 'string')) throw badRequest('tools must be a list of names')
  if (isDone(s)) return send(res, 409, { error: 'session is finished', state: s.state })
  if (inputHeld(s)) throw switchingConflict(s)
  s.spec.escalate_servers = body.tools
  await s.driver.askToolsChanged?.()
  send(res, 200, { tools: body.tools })
}

// Graceful end: the current turn finishes (an abrupt stop is what /interrupt
// is for), but nothing may block on a human anymore — pending approvals are
// denied and later tool prompts auto-deny via s.ending. A harness still
// running once the turn is over is stopped (session-end.mjs).
function handleEnd(res, s) {
  endSession(s)
  send(res, 202, { ending: true })
}

function endSession(s) {
  s.ending = true
  s.endingSince ||= Date.now()
  cancelPendingPermissions(s, 'session ended')
  cancelPendingParks(s, 'session ended')
  abandonSetup(s, 'session ended')
  s.driver.beginEnd()
  armEndTimer(s)
}

function armEndTimer(s) {
  if (s.endTimer || s.forceEnding || isDone(s)) return
  s.endTimer = setInterval(() => maybeForceEnd(s), END_POLL_MS)
  s.endTimer.unref?.()
}

function stopEndTimer(s) {
  clearInterval(s.endTimer)
  s.endTimer = null
}

function maybeForceEnd(s) {
  if (session !== s || isDone(s) || shuttingDown) return stopEndTimer(s)
  // The seed stub has no harness to stop; its End is immediate.
  if (typeof s.driver?.retire !== 'function') return
  if (!endOverdue(s)) return
  stopEndTimer(s)
  void forceEnd(s)
}

// forceEnd stops a harness that outlived its session's end, the way a set-up
// change stops one, and ends the session as the driver would have: the
// control plane finalizes it on session.ended. A harness that can't be
// confirmed stopped takes the daemon with it, as in a set-up change, so no
// second harness can start on its transcript.
async function forceEnd(s) {
  s.forceEnding = true
  const background = countBackgroundTasks(s.backgroundTasks)
  log(`session ${s.id}: the ${s.harness} harness is still running ${END_IDLE_GRACE_MS / 1000}s after the session ended${background > 0 ? ` (${background} background task(s))` : ''}; stopping it`)
  const stopped = await retireDriver(s, END_STOP_GRACE_MS, 'the end')
  clearTaskLedger(s.backgroundTasks)
  if (!stopped) {
    log(`session ${s.id}: FATAL: the ${s.harness} harness did not stop after the session ended; exiting so no second harness can start on its transcript`)
    // The session is done once its end is sent: refuse the create that
    // would follow it while the process is on its way out.
    releasing = true
  }
  // Drivers sync before they report the end; a stopped one may not have.
  await persist(s)
  endNeverStartedSession(s)
  if (stopped) return
  await s.pusher.drain(5000)
  tellFront()
  process.exit(1)
}

// ---- Live set-up change (#2004) ------------------------------------------------------
//
// A chat's sharing changed while its session runs: the harness restarts in
// place on the new set-up at the next turn boundary, resuming the
// conversation, under the same session id and event stream. From the set-up's
// arrival until the swap is done, new input is held for the new harness (a
// member's message must never reach a model set up for its owner alone), and
// what was said meanwhile reaches the new harness first. The pure rules are in
// session-setup.mjs.

function inputHeld(s) {
  return Boolean(s.setup || s.swapping)
}

async function handleSetup(req, res, s) {
  const body = await readBody(req)
  let setup
  try {
    setup = parseSetup(body)
  } catch (err) {
    throw badRequest(err.message)
  }
  if (isDone(s) || s.ending) return send(res, 409, { error: 'session is finished', state: s.state })
  const at = { setup_id: setup.id, state: s.state, background_tasks: countBackgroundTasks(s.backgroundTasks) }
  // The same set-up sent again (an answer the control plane lost) is the one
  // it already is: never a second restart. A session still seeding takes a
  // set-up like a live one — held input, then a swap once its first harness
  // is up and idle — since that harness may already be reading the old spec.
  if (setup.id === s.setup?.id || setup.id === s.swappingSetupId || setup.id === s.appliedSetupId) return send(res, 202, at)
  if (s.setup) log(`session ${s.id}: set-up ${s.setup.id} replaced by ${setup.id} before it applied`)
  // The turn still on the old set-up keeps whoever alone may answer it
  // until a swap replaces that set-up: a later set-up can't lift it.
  s.answersFrom = setup.answersFrom || (inputHeld(s) ? s.answersFrom : '')
  s.setup = setup
  s.authorFilter = setup.keepHeldFrom
  dropHeldFrom(s, setup.keepHeldFrom)
  log(`session ${s.id}: set-up ${setup.id} pending (scope ${setup.fields.instructions_scope || '(none)'}, background ${setup.background}); holding input`)
  armSetupTimer(s)
  maybeApplySetup(s)
  send(res, 202, at)
}

// The control plane re-seeded the workspace for the set-up: it may apply.
async function handleSetupApply(req, res, s) {
  const body = await readBody(req)
  const id = typeof body?.setup_id === 'string' ? body.setup_id : ''
  if (!id) throw badRequest('missing setup_id')
  if (s.setup?.id === id) {
    s.setup.signaled = true
    maybeApplySetup(s)
    return send(res, 200, { applied: false, pending: true })
  }
  if (s.swappingSetupId === id) return send(res, 200, { applied: false, pending: true })
  if (s.appliedSetupId === id) return send(res, 200, { applied: true, pending: false })
  send(res, 409, { error: 'no such set-up pending', state: s.state })
}

function holdMessage(res, s, item) {
  if (isDone(s) || s.ending) return send(res, 409, { error: 'session is not accepting messages', state: s.state })
  s.held.push(item)
  s.messageIds.add(item.messageId)
  // As for a message taken at once: a member speaking ends a task wait, so
  // the turn can finish and the swap can run.
  if (!item.platform) cancelPendingParks(s, NEW_MESSAGE, NEW_MESSAGE_CANCELS)
  maybeApplySetup(s)
  send(res, 202, { queued: true, held: true })
}

function dropHeldFrom(s, keepFrom) {
  const { kept, dropped } = filterHeld(s.held, keepFrom)
  if (dropped === 0) return
  forgetHeld(s, s.held.filter((item) => !kept.includes(item)))
  s.held = kept
  log(`session ${s.id}: dropped ${dropped} held message(s) the chat's new sharing no longer takes`)
}

function dropHeld(s, reason) {
  if (s.held.length > 0) log(`session ${s.id}: dropped ${s.held.length} held message(s): ${reason}`)
  forgetHeld(s, s.held)
  s.held = []
}

// A dropped message was never delivered: one the control plane sends again
// must not be answered as a duplicate.
function forgetHeld(s, items) {
  for (const item of items) s.messageIds.delete(item.messageId)
}

// A command, the shell, a model switch or a compaction can't run on a harness
// about to be replaced; the caller is waiting, so the swap stops waiting for
// background tasks.
function refuseWhileSwitching(s) {
  if (!inputHeld(s)) return
  if (s.setup) {
    s.setup.urgent = true
    maybeApplySetup(s)
  }
  throw switchingConflict(s)
}

function switchingConflict(s) {
  const e = new Error(SWITCHING_MESSAGE)
  e.status = 409
  e.fields = { state: s.state }
  return e
}

function armSetupTimer(s) {
  if (s.setupTimer) return
  s.setupTimer = setInterval(() => maybeApplySetup(s), SETUP_POLL_MS)
  s.setupTimer.unref?.()
}

function stopSetupTimer(s) {
  clearInterval(s.setupTimer)
  s.setupTimer = null
}

function abandonSetup(s, reason) {
  if (s.setup) log(`session ${s.id}: set-up ${s.setup.id} abandoned: ${reason}`)
  s.setup = null
  s.answersFrom = ''
  stopSetupTimer(s)
  dropHeld(s, reason)
}

function maybeApplySetup(s) {
  const setup = s.setup
  if (!setup) return stopSetupTimer(s)
  if (session !== s || isDone(s) || s.ending) return abandonSetup(s, 'session ended')
  if (setupExpired(setup)) {
    // The control plane re-seeds before it signals and ends the session when
    // that fails: no signal means it died or gave up, and the set-up may be
    // one it never meant to run. End, as /end does; the next session is set
    // up afresh.
    log(`session ${s.id}: set-up ${setup.id} got no apply in ${SETUP_APPLY_FALLBACK_MS / 1000}s; ending the session`)
    return endSession(s)
  }
  if (s.swapping || !setupSignaled(setup)) return
  // The seed stub has no harness to retire; its session is never idle.
  if (typeof s.driver?.retire !== 'function') return
  if (!readyToSwap(s, setup, countBackgroundTasks(s.backgroundTasks))) return
  void applySetup(s)
}

// applySetup swaps the harness: the old one winds down quietly (no
// session.ended), a new one starts on the new spec resuming the conversation,
// and the input held meanwhile goes to it. The control reservation keeps
// commands, the shell and the like out throughout.
async function applySetup(s) {
  const setup = s.setup
  s.setup = null
  stopSetupTimer(s)
  s.swapping = true
  s.swappingSetupId = setup.id
  s.controlBusy = 'setup'
  log(`session ${s.id}: restarting the ${s.harness} harness on set-up ${setup.id}`)
  try {
    const background = countBackgroundTasks(s.backgroundTasks)
    if (!(await retireDriver(s, retireGrace(background)))) return await abandonDaemon(s, setup)
    const stopped = countBackgroundTasks(s.backgroundTasks)
    clearTaskLedger(s.backgroundTasks)
    s.backgroundTasks = createTaskLedger()
    // Whatever the old harness was still doing on its way out is over, its
    // background tasks included: an idle already reported carried their count,
    // which no idle flip would correct.
    if (!isDone(s) && s.state !== 'idle') setState(s, 'idle')
    else if (!isDone(s) && Math.max(background, stopped) > 0) s.pusher.emit('session.status', { state: 'idle', background_tasks: 0 })
    if (s.ending || shuttingDown || isDone(s)) {
      dropHeld(s, 'session ended during the set-up change')
      endNeverStartedSession(s)
      return
    }
    const resumedFrom = s.sdkSessionId || s.spec.resume_sdk_session_id || null
    const spec = setupSpec(s.spec, setup.fields, resumedFrom)
    const driver = await constructDriver(s, spec, s.helpers)
    s.spec = spec
    s.driver = driver
    driver.start()
    // Ended while the new harness was being built: it winds down like any.
    if (s.ending || shuttingDown) {
      dropHeld(s, 'session ended during the set-up change')
      if (shuttingDown) await driver.shutdownStop()
      else driver.beginEnd()
      return
    }
    s.appliedSetupId = setup.id
    s.pusher.emit('session.setup_applied', { setup_id: setup.id, instructions_scope: spec.instructions_scope || '', resumed_from: resumedFrom })
    log(`session ${s.id}: set-up ${setup.id} applied; the ${s.harness} harness resumed ${resumedFrom || '(a new conversation)'}`)
    // A later set-up arrived during the swap: what is held waits for it.
    if (!s.setup) replayHeld(s)
  } catch (err) {
    failSetup(s, setup, err)
  } finally {
    s.swapping = false
    s.swappingSetupId = null
    if (s.controlBusy === 'setup') s.controlBusy = null
    if (s.setup) {
      armSetupTimer(s)
      maybeApplySetup(s)
    } else {
      // The new set-up runs: what it asks is anyone's to answer again.
      s.answersFrom = ''
    }
  }
}

// retireDriver stops the harness quietly, bounded throughout: one that won't
// stop on its own within grace is killed, and false means even that wasn't
// confirmed — a second harness must never run on the same transcript.
async function retireDriver(s, grace, during = 'the set-up change') {
  const d = s.driver
  // A wind-down that fails can't vouch the harness is gone.
  const stopped = d.retire().then(() => true, (err) => {
    log(`session ${s.id}: harness wind-down failed: ${err?.message || err}`)
    return false
  })
  if (await settledWithin(stopped, grace)) return true
  log(`session ${s.id}: harness still running ${grace / 1000}s into ${during}; stopping it`)
  try {
    const force = typeof d.forceStop === 'function' ? d.forceStop() : d.shutdownStop()
    await settledWithin(Promise.resolve(force).catch((err) => log(`session ${s.id}: harness stop failed: ${err?.message || err}`)), RETIRE_ABORT_MS)
  } catch (err) {
    log(`session ${s.id}: harness stop failed: ${err?.message || err}`)
  }
  return await settledWithin(stopped, RETIRE_ABORT_MS)
}

// abandonDaemon is the last resort of a swap whose old harness could not be
// confirmed gone: starting another would put two on one transcript, and this
// daemon can no longer vouch for the VM. The session errors, and the daemon
// exits; nothing restarts it, so the control plane finalizes the session on
// that error, releases the VM, and the next session boots on a fresh one.
async function abandonDaemon(s, setup) {
  log(`session ${s.id}: FATAL: the ${s.harness} harness did not stop for set-up ${setup.id}; ending the session and exiting so no second harness can start on its transcript`)
  dropHeld(s, 'the harness did not stop')
  if (!isDone(s)) {
    s.state = 'error'
    s.pusher.emit('session.error', { message: "failed to restart the session on the chat's new sharing: the old harness did not stop" })
  }
  await s.pusher.drain(5000)
  tellFront()
  process.exit(1)
}

// replayHeld hands the held input to the new harness, in order. Each is
// marked held on the timeline: it arrived after the control plane sent it,
// so its turn can't be told from the one it was sent during (#1837).
function replayHeld(s) {
  const items = s.held.splice(0)
  for (const [i, item] of items.entries()) {
    const pendingCount = s.pendingContexts.length
    const prompt = pendingCount > 0
      ? `${item.prompt}\n\n${s.pendingContexts.slice(0, pendingCount).join('\n\n')}`
      : item.prompt
    if (!s.driver.queueMessage(prompt, item.messageId)) {
      log(`session ${s.id}: the restarted harness refused held input; dropping ${items.length - i} message(s)`)
      forgetHeld(s, items.slice(i))
      return
    }
    if (pendingCount > 0) s.pendingContexts.splice(0, pendingCount)
    emitUserMessage(s, heldMessage(item.visible))
  }
}

function failSetup(s, setup, err) {
  log(`session ${s.id}: set-up ${setup.id} failed: ${err?.stack || err}`)
  dropHeld(s, 'the set-up change failed')
  if (isDone(s)) return
  s.state = 'error'
  s.pusher.emit('session.error', { message: `failed to restart the session on the chat's new sharing: ${err?.message || err}` })
}

// endUndeliverable ends a live session whose events can no longer reach the
// control plane (#1664): it refused them, or revoked the session's identity.
// Its turns would run where no client can see them, which is how chats went
// silent for good. Ending it closes the driver's input, so new messages get
// the finished-session 409. /healthz names it as undeliverable_session, since
// its session.ended can never arrive: the control plane finalizes the row
// when a send or End finds it so, and the next create starts afresh.
function endUndeliverable(s, reason) {
  // Recorded even when the session is already ending or done: its
  // session.ended is lost either way, so the CP must still finalize it.
  s.undeliverable = reason
  tellFront()
  if (isDone(s) || s.ending) return
  log(`session ${s.id}: event delivery stopped (${reason}); ending the session`)
  s.ending = true
  cancelPendingPermissions(s, 'session event delivery stopped')
  cancelPendingParks(s, 'session event delivery stopped')
  s.driver?.beginEnd()
  // A turn in flight would run on unseen, spending tokens and running tools
  // (claude's model credential is not brokered): interrupt it, as the
  // control plane stops an orphaned session.
  if ((s.state === 'working' || s.state === 'blocked') && typeof s.driver?.interrupt === 'function') {
    const drainingTurnId = startInterrupt(s)
    Promise.resolve()
      .then(() => s.driver.interrupt())
      .catch((err) => log(`session ${s.id}: interrupt after delivery stopped failed: ${err?.message || err}`))
      .finally(() => {
        s.pusher.finishDrainingTurn(drainingTurnId)
        // codex and opencode leave the wind-down to the turn's result, which
        // the interrupt suppresses: end again now the turn is over (every
        // driver's beginEnd is idempotent).
        if (!isDone(s)) s.driver.beginEnd()
      })
  }
}

// hostedRoute: the sessions API only, without its shell. Files, the desktop,
// skills to unpack and memory to reclaim belong to a computer.
function hostedRoute(path) {
  if (path === '/healthz') return true
  return path.startsWith('/v1/sessions') && !path.endsWith('/shell')
}

let activeRequests = 0
const server = createServer(async (req, res) => {
  activeRequests++
  res.once('close', () => { activeRequests-- })
  try {
    const url = new URL(req.url, 'http://localhost')
    const auth = req.headers.authorization || ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''

    // Platform run tools for the opencode harness (#1392): called by the
    // opencode child's file tools with the PER-SESSION bearer, not the
    // daemon token — so this dispatches BEFORE the global token gate (which
    // would 401 it; caught in review) and does its own constant-time check.
    // parkTurn blocks the response until the wake. Chats with task_waits
    // (#1911) call it too, for wait_for_task.
    if (req.method === 'POST' && url.pathname.startsWith('/v1/platform-tools/')) {
      const s = session
      if (!s || !platformToolsTokenMatches(s, token)) return send(res, 401, { error: 'unauthorized' })
      const name = url.pathname.split('/').filter(Boolean)[2] || ''
      const args = await readBody(req)
      const r = await handlePlatformTool(s, { parkTurn, MAX_SLEEP_SECONDS }, name, args)
      return send(res, r.status, r.body)
    }

    if (!tokenMatches(token)) return send(res, 401, { error: 'unauthorized' })
    // Nothing reaches a process on its way out: 410 is how the session host
    // and the control plane know to start another one.
    if (releasing) return send(res, 410, { error: 'this process is ending' })
    if (HOSTED && !hostedRoute(url.pathname)) return send(res, 404, { error: 'this agent has no computer' })

    if (req.method === 'GET' && url.pathname === '/healthz') {
      return send(res, 200, {
        ok: true,
        version: VERSION,
        process: PROCESS,
        // Capability negotiation: the CP refuses to start sessions that need
        // a feature this daemon build lacks (fail loudly, never drop tools).
        // 'escalation' = the canUseTool policy gate + blocked-state signaling
        // for async human-in-the-loop (#731).
        // 'files' = the workspace file API (#732): list/read/write under $HOME.
        // 'park' = the platform tool park/resolve lifecycle (#803): sleep
        // tools + POST /parks/{id}/resolve.
        // 'reclaim' = POST /reclaim, the in-guest memory reclaim hook (#851).
        // 'skillfetch' = POST /v1/skills/fetch, in-VM download of external
        // skill content (#885).
        // pi-multiprovider (#1149): this daemon routes each session to the
        // provider that owns the model, instead of pinning 'nebius'. The CP
        // refuses a non-nebius model against a daemon without it — workspace
        // VMs keep the image they booted with, so the fleet runs a mix.
        // pi-gateway (#1193): this VM expects its model catalog to name the
        // platform LLM gateway and reads $ZWRM_GATEWAY_TOKEN for the
        // credential — it holds no vendor key. The CP refuses a pi session on
        // a daemon without it, because such a VM has a baked vendor-endpoint
        // catalog and no key to use with it. Implies pi-multiprovider.
        // HARNESS_CAPS (registry-derived, #1160): one same-named cap per
        // hostable harness except claude — 'pi' (#1063, embedded pi SDK) and
        // 'codex' (#1088, `codex app-server` over JSON-RPC; connector tools
        // are not bridged there yet — the driver refuses a session that
        // configures them, #1090). Derived, not listed, so a harness cannot
        // be hostable but unadvertised (the CP would never route it) or
        // advertised but unhostable (every create would 400).
        // 'message-context' (#1297): POST /messages validates and preserves
        // attachment metadata in the model prompt and durable event stream.
        // 'bulk-attachments' (#1666): a message may reference 100 files of up
        // to 100 MiB each (message-context.mjs), and GET /v1/files serves one
        // byte range. The CP refuses more than 8 files, or any file over 2 MiB,
        // on a daemon without it.
        // 'file-search' (#1297): /v1/files performs a bounded local recursive
        // path search, avoiding one CP-to-VM request per directory.
        // 'background-tasks' (#1251): this daemon reports background_tasks
        // below (and on idle session.status payloads), so the CP may trust a
        // zero. Without the cap the CP treats the count as unknown and keeps
        // today's suspend/complete behavior.
        // 'agent-identity' (#1472): renewable attested identity and local
        // MCP/inference proxies; required by session creation.
        // 'model-switch' (#1552): POST /v1/sessions/{id}/model re-points a
        // live session at another model/effort between turns and records
        // session.model_changed; the CP refuses the switch on a daemon
        // without it rather than persisting a model the VM never applied.
        // 'opencode-gateway' says this build seeds the opencode gateway
        // config (#1392) — the CP refuses opencode sessions on daemons
        // without it, exactly as 'pi-gateway' guards pi's catalog (#1193).
        // 'commands' (#1429): harness-driver command discovery/invocation.
        // 'shell' (#1429): immediate operator shell with durable context.
        // 'compact' (#1553): POST /v1/sessions/{id}/compact summarizes the
        // conversation between turns and records context.compacted; the
        // CP refuses the call on a daemon without it.
        // 'image-mcp' (#1676): this build mounts the image's /etc/zwrm/mcp.d
        // stdio servers into every session; image_mcp_servers lists them.
        // 'desktop' (#1680): /desktop status/start/control plus the
        // Upgrade: zwrm-vnc relay; `desktop` says whether the image has one.
        // 'speaker-attribution' (#1784): a shared chat's messages are led
        // by "[From: …]" and their own such lines escaped (attribute_author);
        // the CP tells the model so only when this is advertised.
        // 'session-instructions' (#1832): a resumed conversation runs on the
        // session's own append_system_prompt, not the one it started with
        // (claude: snapshot false; codex: a thread whose instructions_scope
        // changed is rebuilt without its old developer instructions). The
        // CP resumes a chat shared since its conversation began only here.
        // 'task-waits' (#1911): a spec's task_waits gives the session the
        // wait_for_task platform tool on every harness, in runs and chats
        // alike, which parks the turn on a task (park kind 'task') until the
        // CP resolves it with the task's result or question, or the deadline
        // passes; a member's message ends the wait. The CP sets task_waits
        // only on a daemon with it.
        // 'session-setup' (#2004): POST /v1/sessions/{id}/setup carries a
        // chat's new sharing into its live session: input is held from then
        // on, and at the next turn boundary, once …/setup/apply says the
        // workspace is re-seeded, the harness restarts in place on the new
        // instructions, resuming the conversation (session.setup_applied).
        // Without it the CP ends the session to change its set-up.
        caps: ['mcp', 'escalation', 'tool-asks', 'files', 'file-search', 'message-context', 'bulk-attachments', 'park', 'reclaim', 'skillfetch', 'pi-multiprovider', 'pi-gateway', 'opencode-gateway', 'background-tasks', 'tool-policy', 'agent-identity', 'commands', 'shell', 'model-switch', 'compact', 'image-mcp', 'desktop', 'speaker-attribution', 'session-instructions', 'platform-messages', 'task-questions', 'task-waits', 'session-setup', 'spoken-messages', ...HARNESS_CAPS],
        active_session: session && !isDone(session) ? session.id : null,
        state: session?.state ?? null,
        harness: session?.harness ?? null,
        // For the front: which conversation this process writes, and what a
        // spec may ask of each harness it loaded.
        sdk_session_id: session?.sdkSessionId ?? null,
        harness_modes: HARNESS_MODES,
        // How much of its session's the control plane hasn't got yet.
        queued_events: session?.pusher.queue.length ?? 0,
        // A session ended because its events could no longer reach the
        // control plane (#1664): its session.ended never will, so the CP
        // finalizes the row itself.
        undeliverable_session: session?.undeliverable ? session.id : null,
        // Live background work (#1251): tasks the harness still tracks after
        // a turn's result (background subagents / shells). The idle-suspend
        // sweep and the run reaper defer while this is non-zero.
        background_tasks: session ? countBackgroundTasks(session.backgroundTasks) : 0,
        ...await computerState(),
      })
    }

    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] === 'v1' && parts[1] === 'sessions') {
      if (req.method === 'POST' && parts.length === 2) return await handleCreate(req, res)
      const s = session
      if (!s || s.id !== parts[2]) return send(res, 404, { error: 'no such session' })
      const action = parts[3]
      if (req.method === 'GET' && parts.length === 3) return send(res, 200, snapshot(s))
      if (req.method === 'GET' && action === 'commands' && parts.length === 4) return await handleCommands(res, s)
      if (req.method === 'POST' && action === 'messages' && parts.length === 4) return await handleMessage(req, res, s)
      if (req.method === 'POST' && action === 'spoken-messages' && parts.length === 4) return await handleMessage(req, res, s, 'voice')
      if (req.method === 'POST' && action === 'deferred-messages' && parts.length === 4) return await handleMessage(req, res, s, 'deferred')
      if (req.method === 'POST' && action === 'stay' && parts.length === 4) return await handleStay(req, res, s)
      if (req.method === 'POST' && action === 'interrupt-spoken' && parts.length === 4) return await handleMemberInterrupt(req, res, s, 'voice')
      if (req.method === 'POST' && action === 'interrupt-message' && parts.length === 4) return await handleMemberInterrupt(req, res, s, 'deferred')
      if (req.method === 'POST' && action === 'command' && parts.length === 4) return await handleCommand(req, res, s)
      if (req.method === 'POST' && action === 'shell' && parts.length === 4) return await handleShell(req, res, s)
      if (req.method === 'POST' && action === 'interrupt' && parts.length === 4) return await handleInterrupt(res, s)
      if (req.method === 'POST' && action === 'permissions' && parts.length === 5) return await handlePermission(req, res, s, parts[4])
      if (req.method === 'POST' && action === 'parks' && parts.length === 6 && parts[5] === 'resolve') return await handleParkResolve(req, res, s, parts[4])
      if (req.method === 'POST' && action === 'mode' && parts.length === 4) return await handleMode(req, res, s)
      if (req.method === 'POST' && action === 'ask-tools' && parts.length === 4) return await handleAskTools(req, res, s)
      if (req.method === 'POST' && action === 'model' && parts.length === 4) return await handleModel(req, res, s)
      if (req.method === 'POST' && action === 'compact' && parts.length === 4) return await handleCompact(req, res, s)
      if (req.method === 'POST' && action === 'end' && parts.length === 4) return handleEnd(res, s)
      if (req.method === 'POST' && action === 'setup' && parts.length === 4) return await handleSetup(req, res, s)
      if (req.method === 'POST' && action === 'setup' && parts.length === 5 && parts[4] === 'apply') return await handleSetupApply(req, res, s)
    }
    send(res, 404, { error: 'not found' })
  } catch (err) {
    if (err?.status) return send(res, err.status, { error: err.message, ...(err.fields || {}) })
    log('request failed:', err?.stack || err)
    if (!res.headersSent) send(res, 500, { error: 'internal error' })
  }
})

// A listen failure must exit non-zero rather than being swallowed by the
// uncaughtException log-and-continue handler.
server.on('error', (err) => {
  console.error(`zwrm-agentd failed to listen: ${err?.message || err}`)
  process.exit(1)
})
if (HOSTED) server.listen(HOSTED.socket, () => log(`zwrm-agentd ${VERSION} serving a session host`))
else server.listen(config.socket, () => log(`zwrm-agentd ${VERSION} ready for a session`))

// Log-and-continue: an unexpected throw from SDK internals must not take down
// the daemon (and with it the HTTP surface) while a session may be salvageable.
// The control plane sees real trouble via session.error events and /healthz.
process.on('unhandledRejection', (err) => log('unhandled rejection:', err?.stack || err))
process.on('uncaughtException', (err) => log('uncaught exception:', err?.stack || err))

// release ends a process on a session host with its conversation left as it
// is (#2474): what the control plane lacks is sent first, and no event says
// the session ended, because it didn't.
let releasing = false
async function release(why) {
  if (releasing) return
  releasing = true
  log(`releasing the process: ${why}`)
  const s = session
  if (s && !isDone(s)) {
    cancelPendingPermissions(s, 'the question was not answered in time')
    cancelPendingParks(s, 'daemon shutting down')
    if (s.state !== 'idle') {
      // In the middle of an answer: it stops there, like an interrupt, and its
      // clients see that.
      const draining = startInterrupt(s)
      try { await s.driver.interrupt() } finally { s.pusher.finishDrainingTurn(draining) }
    }
    await s.transcript?.save()
  }
  await s?.pusher.drain(10_000)
  process.exit(0)
}

if (HOSTED) {
  const started = Date.now()
  new IdleRelease({
    idleMs: (Number(HOSTED.idle_seconds) || 60) * 1000,
    waitMs: (Number(HOSTED.wait_seconds) || 1800) * 1000,
    idle: () => {
      const s = session
      // A process nobody has used is the session host's to keep or end.
      if (!s || creating || activeRequests > 0) return 0
      if (isDone(s)) return s.pusher.queue.length === 0 ? s.idleSince || started : 0
      if (s.stayUntil > Date.now()) return 0
      if (s.state !== 'idle' || s.controlBusy || inputHeld(s) || s.pusher.queue.length > 0) return 0
      if (s.transcript?.unsaved) {
        void s.transcript.save()
        return 0
      }
      return s.idleSince
    },
    waiting: () => {
      const s = session
      if (!s || isDone(s)) return 0
      // A wait (parks) ends at its own deadline; a question only here.
      const since = [...s.pending.values()].map((p) => p.ts)
      return since.length > 0 ? Math.min(...since) : 0
    },
    expire: () => {
      cancelPendingPermissions(session, 'nobody answered in time; carry on without it and say so')
      resumeIfUnblocked(session)
    },
    release: () => void release('the conversation is idle'),
  })
}

let shuttingDown = false
async function shutdown(sig) {
  if (shuttingDown) return
  shuttingDown = true
  log(`${sig}: shutting down`)
  server.close()
  const s = session
  // Its session is over (or never began): another may run by now, and nothing
  // hurries. Otherwise the whole computer stops.
  const over = !s || isDone(s)
  if (s && !isDone(s)) {
    cancelPendingPermissions(s, 'daemon shutting down')
    cancelPendingParks(s, 'daemon shutting down')
    await s.driver.shutdownStop()
    // Let the driver finish and emit its terminal events BEFORE draining —
    // drain() stops the pusher, after which nothing more can be sent.
    const deadline = Date.now() + 5000
    while (!isDone(s) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  await s?.pusher.drain(5000)
  tellFront()
  if (over) await childrenGone()
  process.exit(0)
}

// childrenGone waits for the programs this process started itself: a harness
// told to stop has some seconds before the timer of whoever told it kills it,
// and that timer is in this process. What a session left running in the
// background is nobody's child any more, and stays.
const CHILDREN_MS = 10_000
async function childrenGone() {
  const deadline = Date.now() + CHILDREN_MS
  while (Date.now() < deadline && hasChildren()) await new Promise((r) => setTimeout(r, 100))
}

function hasChildren() {
  return readdirSync('/proc').some((pid) => {
    if (!/^\d+$/.test(pid)) return false
    try {
      // pid (name) state parent …, and a name may hold anything.
      const [state, parent] = readFileSync(`/proc/${pid}/stat`, 'latin1').split(') ').at(-1).split(' ')
      return Number(parent) === process.pid && state !== 'Z'
    } catch {
      return false // gone meanwhile
    }
  })
}

// tellFront leaves with the front what it can't ask any more once this process
// is gone: how far the session was, so that it can still say so.
let told = ''
function tellFront() {
  if (!process.connected || !session) return
  const report = { snapshot: snapshot(session), undeliverable: Boolean(session.undeliverable) }
  const text = JSON.stringify(report)
  if (text === told) return
  told = text
  process.send(report)
}
if (!HOSTED && process.send) {
  setInterval(tellFront, 500).unref()
  // Without its front nobody can reach this session any more.
  process.on('disconnect', () => void shutdown('the front is gone'))
  // Its output goes to the front too, and must not end it first.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})
}
const onSignal = (sig) => (HOSTED ? release(sig) : shutdown(sig))
process.on('SIGTERM', () => onSignal('SIGTERM'))
process.on('SIGINT', () => onSignal('SIGINT'))
