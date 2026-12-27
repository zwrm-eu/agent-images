// Pi harness driver (#1063): hosts a pi coding-agent session in-process via
// the pi SDK and translates its event stream into the platform's existing
// claude-stream-json-shaped contract (see drivers/pi-translate.mjs for the
// load-bearing consumers).
//
// Differences from the claude driver, by design:
//  - In-process SDK, no subprocess: errors are API-shaped (classifyPiError),
//    a guest OOM kills the daemon itself (the CP sees the dead session).
//  - The resume handle is the pi session FILE PATH under
//    ~/.pi/agent/sessions/ (SessionManager.open takes a path); it lives on
//    the workspace volume, so resume survives VM destroy.
//  - Cost: sdk.result.total_cost_usd must be session-ROW-cumulative
//    (AccrueAgentSessionCost banks GREATEST-diffs), while pi's
//    SessionStats.cost is session-FILE-cumulative — a resumed file carries
//    prior turns' cost. The baseline captured at start bridges the two.
//  - Results are EVENT-driven, not promise-driven: `prompt()` resolves
//    immediately when the SDK queues a followUp mid-stream, so a per-promise
//    result would fire mid-run. Instead each `agent_end` cycle emits one
//    sdk.result and `agent_settled` drives idle/finish — the SDK's own idea
//    of "a run finished" and "nothing left to do".
//  - Permission gate: an inline extension's blocking `tool_call` handler
//    replaces canUseTool over the SAME pending map + HTTP decision endpoint.
//    The SDK never forwards the abort signal into extension handlers, so
//    interrupt() must cancel pending gate promises itself or abort() would
//    deadlock behind them.
//  - Platform tools ride the MCP → pi bridge (#1065): every mcp_servers
//    entry surfaces as `mcp__<slug>__<tool>` custom tools, and unattended
//    runs additionally get native sleep/park tools. The `pi` daemon cap
//    implies the bridge — 0.7.0 (driver without bridge) never shipped.

import { randomUUID } from 'node:crypto'
import { contextTokensFromUsage, contextUsagePayload } from '../event-payloads.mjs'
import { resolve as pathResolve } from 'node:path'
// What pi's own CLI runs, and not the package's main entry: that is some 1,700
// files, which take twice the CPU to start and 15 MB more to keep.
import {
  createAgentSession,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  resolveCliModel,
} from '../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js'
import {
  assistantPayload,
  classifyPiError,
  initPayload,
  lastAssistantText,
  mapEffort,
  partialPayload,
  resultPayload,
  sumAssistantUsage,
  toolResultsPayload,
  turnErrorMessage,
  usagePayload,
} from './pi-translate.mjs'
import {
  buildBridgedTools,
  DEFERRED_TOOLS_SECTION,
  deferredToolsSection,
  searchLoadedToolNames,
  toolBudgetChars,
} from './mcp-bridge.mjs'
import { buildRunTools } from './pi-run-tools.mjs'
import { MEMORY_READS, platformToolNames } from './run-tools.mjs'
import { evaluateToolPolicy } from './tool-policy.mjs'
import { CALL_NOTE, SPOKEN_MODEL, SPOKEN_NOTE, spokenModel, withNote } from './pi-voice.mjs'
import { compactionReserves, keepCompactionReserves, providerForModel, toolBudgetWindow } from './pi-provider.mjs'
import { READ_FILE_TOOL, keepNewestImages } from '../event-bounds.mjs'
import { inputTaken } from '../message-context.mjs'
import { TRANSCRIPT_HANDLE } from '../hosted.mjs'

// pi's tool_search tool (createToolSearchExtension), by the name pi gives it;
// pi does not export the constant.
const TOOL_SEARCH = 'tool_search'
// How many tools one tool_search may load (#2026): pi loads every match up
// to its limit, 8 unless the model asks for more, and nothing unloads them,
// so the declared tools would only grow.
const TOOL_SEARCH_DEFAULT_LIMIT = 5
const TOOL_SEARCH_MAX_LIMIT = 8

// How long an interrupt waits for prompts pi is still preparing, which takes it
// a moment.
const PREPARE_WAIT_MS = 5000

// Belt only, and deliberately NOT kept in lockstep with state.PiModels[0] —
// that is now z-ai/glm-5.2 (lyceum), and hardcoding a second vendor's model as
// the daemon's last resort would make the belt itself unrunnable on a
// nebius-only deployment. The CP resolves empty models to the agent/catalog
// default before the spec reaches this driver, so this only fires for a direct
// POST to the daemon. If the VM's catalog does not list it, provider
// resolution below fails loudly rather than guessing.
//
// A GATEWAY SLUG since #1193, matching what the catalog is keyed by: models.json
// now names the platform gateway as every provider endpoint, and the gateway
// accepts slugs only — the vendor's own id (Qwen/Qwen3-235B-A22B-Instruct-2507)
// would 404 as an unknown model.
const DEFAULT_PI_MODEL = 'qwen/qwen3-235b-instruct'

// The permission modes this harness can host. Exported so the server's driver
// registry (drivers/registry.mjs) can enforce the same set at session create
// and on the pre-seed stub — a mode accepted there and rejected here would 200
// the request and then kill the session when construction runs (#1160 review).
export const SUPPORTED_PERMISSION_MODES = new Set(['default', 'bypassPermissions'])

// The base prompt of an agent without a computer (#2474), in place of pi's,
// which is written for a coding agent at a terminal. The agent's own
// instructions follow it as for any other session.
export const hostedSystemPrompt = (spec) =>
  `You are an AI agent${spec.interactive ? ' that people talk to in a chat' : ''}. You work with the tools you are given and have no computer: there are no files${spec.hosted?.files ? ' but those of this chat' : ''}, no shell and no browser, so never offer to run something or to create a file${spec.hosted?.files ? ' your tools can\'t make' : ''}. ` +
  (spec.hosted?.files ? `The files people attach, and images you make, are kept with this chat: read them with ${READ_FILE_TOOL}. ` +
    `Write a document for a person as a Markdown file with ${WRITE_FILE_TOOL}, which they can open and edit beside the chat; change part of a file with ${EDIT_FILE_TOOL}. ` : '') +
  'If a question needs something your tools can\'t do, say so.'

// What such a session writes the chat's text files with (#2507). They ask
// before writing as a computer's own write and edit tools do.
const WRITE_FILE_TOOL = 'mcp__zwrm__write_file'
const EDIT_FILE_TOOL = 'mcp__zwrm__edit_file'

// What such a session reads its own skills and files with (the control
// plane's mcpserver/no_computer.go).
const HOSTED_READS = ['mcp__zwrm__read_skill', READ_FILE_TOOL]

// Looks questions up on the web while a deep research runs, and is refused by
// the control plane otherwise (its mcpserver/research.go).
const RESEARCH_TOOL = 'mcp__zwrm__research'

// Saves into a knowledge base (its mcpserver/knowledge_documents.go, #2818). Nobody
// is asked before a save, in any mode: which knowledge bases an agent may save
// into, and that a person's document stays as it is, the control plane decides.
const SAVE_KNOWLEDGE_TOOL = 'mcp__zwrm__save_to_knowledge'

// createPiDriver constructs the driver asynchronously (the pi SDK's session
// creation is async, unlike claude's query()). Throws with .status for
// client-caused failures; the caller owns not publishing a half-built session.
export async function createPiDriver(s, spec, h) {
  const home = process.env.HOME || '/home/agent'
  // Without a computer (#2474) the conversation lives in the control plane,
  // and nothing of the process's own directory may reach the prompt: it
  // differs from one process to the next.
  const hosted = h.transcript
  const cwd = hosted ? '/' : spec.cwd || home
  const agentDir = pathResolve(home, '.pi/agent')

  // The daemon launch sources zwrmd-env.sh (image ENV, since #1347) and
  // zwrmd-agent-env.sh (boot config) — but NOT pi-env.sh, so the profile.d
  // export from #1062 still never reaches this process. Set it before any pi
  // machinery runs (it also covers `pi` CLI children spawned by tools).
  process.env.PI_SKIP_VERSION_CHECK = '1'
  // The pi CLI entry sets this for its children; the SDK-embedded path does
  // not. Without it, a login shell spawned by this session's bash tool
  // (`bash -l`, `su - agent`) re-enters the login profile and execs an
  // interactive `pi --continue`, wedging the tool call (#1064 review).
  process.env.PI_CODING_AGENT = 'true'
  // Per-session env rides the daemon process: the daemon hosts one session
  // at a time and pi's tools (bash, …) inherit process.env. HOME is skipped —
  // overriding it would desynchronize the resume jail from where the SDK
  // actually writes session files.
  for (const [k, v] of Object.entries(spec.env || {})) {
    if (k === 'HOME') continue
    process.env[k] = v
  }

  process.env.ZWRM_GATEWAY_TOKEN = 'broker'
  let mode = spec.permission_mode || 'bypassPermissions'
  if (!SUPPORTED_PERMISSION_MODES.has(mode)) {
    const e = new Error(`the pi harness supports permission modes 'default' and 'bypassPermissions', not '${mode}'`)
    e.status = 400
    throw e
  }


  // Resume handle = session file path. Jail it to pi's sessions dir: the CP
  // round-trips what an earlier init event reported, but the daemon is the
  // last line against a tampered value pointing at an arbitrary file.
  let sessionManager
  if (hosted) {
    try {
      sessionManager = SessionManager.inMemory(cwd, undefined, hosted.source())
    } catch (err) {
      const e = new Error(`the conversation could not be read: ${err?.message || err}`)
      e.status = 500
      throw e
    }
    hosted.source = () => {
      const header = sessionManager.getHeader()
      return header ? [header, ...sessionManager.getEntries()] : sessionManager.getEntries()
    }
  } else if (spec.resume_sdk_session_id) {
    const sessionsRoot = pathResolve(agentDir, 'sessions')
    const p = pathResolve(spec.resume_sdk_session_id)
    if (p !== sessionsRoot && !p.startsWith(sessionsRoot + '/')) {
      const e = new Error('resume handle is not a pi session file')
      e.status = 400
      throw e
    }
    try {
      sessionManager = SessionManager.open(p)
    } catch (err) {
      // A corrupt/unparseable session file is a client-state problem, not a
      // daemon fault. (A MISSING file silently starts fresh — SDK behavior.)
      const e = new Error(`resume failed: ${err?.message || err}`)
      e.status = 400
      throw e
    }
  } else {
    sessionManager = SessionManager.create(cwd)
  }

  // The providers + catalog come from the platform-seeded
  // ~/.pi/agent/models.json (#1075). The gateway applies the org's policy.
  //
  // The provider follows the MODEL (#1142): the catalog spans vendors, and the
  // same file names the owner of each model id. A hardcoded provider sends a
  // second vendor's model to the first vendor's endpoint and 404s (#1149).
  const modelRuntime = await ModelRuntime.create()
  const piModel = spec.model || DEFAULT_PI_MODEL
  // Refuse rather than fall back to a fixed provider. pi does NOT reject a
  // model that is absent from the provider it is handed: resolveCliModel calls
  // buildFallbackModel, which clones a model from that provider and overwrites
  // its id, so the request goes to the WRONG vendor and returns a bodyless 404.
  // The session then ends stop_reason=error with zero tokens — nothing
  // throws, so the `!resolved.model` guard below cannot see it. Since #1363
  // that turn at least lands as an error result instead of an empty
  // subtype=success, but it is still a wrong-vendor request the user cannot
  // diagnose. That is #1149 exactly, so a best-effort default here would
  // reintroduce the bug this file exists to fix.
  //
  // Unattributable means the VM's catalog and the caller disagree: a truncated
  // or unreadable models.json, or a model the control plane knows and this
  // (older) image does not. Both are real conditions that want a loud, specific
  // error naming the workspace restart that fixes them.
  const piProvider = providerForModel(agentDir, piModel)
  if (!piProvider) {
    const e = new Error(
      `model ${piModel} is not in this VM's catalog (~/.pi/agent/models.json); ` +
        'restart the workspace VM to pick up the current catalog',
    )
    e.status = 400
    throw e
  }
  const resolved = resolveCliModel({
    cliProvider: piProvider,
    cliModel: piModel,
    modelRuntime,
  })
  if (!resolved.model) {
    const e = new Error(`model resolution failed: ${resolved.error || `unknown model ${piModel}`}`)
    e.status = 400
    throw e
  }
  if (resolved.warning) h.log(`pi model resolution: ${resolved.warning}`)

  // The platform tools this session has (#803, #1911): they park the turn
  // and run nothing, so no person is ever asked to approve one, in any mode.
  // tool_search (#2026) runs nothing either: it only loads tool definitions.
  // Nor does looking through the session's own memories, or reading its skills,
  // which with a computer lie there as files the model has been shown.
  // A deep research (#2511) was the person's own wish, so its rounds don't ask.
  // Nor does saving into a knowledge base (#2818).
  const platformTools = new Set([...platformToolNames(spec), TOOL_SEARCH, RESEARCH_TOOL, SAVE_KNOWLEDGE_TOOL, ...MEMORY_READS, ...(hosted ? HOSTED_READS : [])])

  // The gate extension is registered unconditionally and consults `mode` at
  // call time, so a mid-session mode switch applies to the next tool call —
  // matching the claude driver's setPermissionMode semantics.
  const gateExtension = {
    name: 'zwrm-gate',
    factory: (pi) => {
      pi.on('tool_call', async (ev) => {
        // After /end, the in-flight turn may still reach for another tool; a
        // new pending prompt would wedge the wind-down forever, so deny
        // immediately (no permission.request — nobody is left to answer it).
        if (s.ending) return { block: true, reason: 'session ended' }
        // Tool policy (#1330) rules ahead of the permission mode: a blocked
        // tool is refused in EVERY mode, and a confirm verdict (destructive
        // zwrm subcommand) forces the permission prompt below even in
        // bypassPermissions / auto-approve. Unattended runs have nobody to
        // answer a prompt, so the evaluator downgrades confirm to a block
        // there instead of wedging the turn.
        let forceConfirm = false
        if (spec.tool_policy) {
          const verdict = evaluateToolPolicy(spec.tool_policy, ev.toolName, ev.input,
            { interactive: Boolean(spec.interactive) })
          if (verdict.block) return { block: true, reason: verdict.reason }
          forceConfirm = Boolean(verdict.confirm)
        }
        if (platformTools.has(ev.toolName) && !forceConfirm) return undefined
        if (mode === 'bypassPermissions' && !forceConfirm && !h.isEscalatedTool(ev.toolName, spec.escalate_servers)) return undefined
        if (spec.auto_approve && !forceConfirm && !h.isEscalatedTool(ev.toolName, spec.escalate_servers)) {
          return undefined
        }
        const requestId = randomUUID()
        s.pusher.emit('permission.request', {
          request_id: requestId,
          tool_name: ev.toolName,
          input: ev.input,
          tool_use_id: ev.toolCallId,
        })
        h.setState(s, 'blocked')
        // Resolved by POST /permissions/{request_id} through the shared
        // pending map — or canceled by interrupt()/end/shutdown, which MUST
        // resolve it (the SDK never aborts a pending extension handler, so an
        // unresolved promise here deadlocks session.abort()).
        const decision = await new Promise((resolve) => {
          s.pending.set(requestId, { resolve, toolName: ev.toolName, input: ev.input, ts: Date.now() })
        })
        if (decision.behavior === 'allow') {
          // pi's documented argument-patch mechanism: mutate input in place.
          // Snapshot FIRST: handlePermission's default updatedInput is
          // p.input, which aliases ev.input — deleting before copying would
          // wipe the approved tool's arguments (review finding).
          if (decision.updatedInput && typeof decision.updatedInput === 'object') {
            const next = { ...decision.updatedInput }
            for (const k of Object.keys(ev.input)) delete ev.input[k]
            Object.assign(ev.input, next)
          }
          return undefined
        }
        return { block: true, reason: decision.message || 'denied by user' }
      })
    },
  }

  // One settings manager for the loader and the session, carrying the
  // platform's compaction size (COMPACT_AT_TOKENS) on top of settings.json.
  const settingsManager = hosted ? SettingsManager.inMemory({ enableInstallTelemetry: false, enableAnalytics: false }) : SettingsManager.create(cwd, agentDir)
  keepCompactionReserves(settingsManager, compactionReserves(agentDir))

  // Deferred connector tools (#2026): the bridge leaves the tools of servers
  // past its budget out of every request (exposure "deferred"), and the
  // model loads the ones it needs with pi's tool_search, which is switched
  // on once the session exists (below). Set once the bridge is built; the
  // extension reads it before each prompt.
  const toolLoadingExtension = {
    name: 'zwrm-tool-loading',
    factory: (pi) => {
      // pi's documented argument patch: input is mutated in place.
      pi.on('tool_call', (ev) => {
        if (ev.toolName !== TOOL_SEARCH || !ev.input || typeof ev.input !== 'object') return undefined
        const asked = Number.isInteger(ev.input.limit) && ev.input.limit > 0 ? ev.input.limit : TOOL_SEARCH_DEFAULT_LIMIT
        ev.input.limit = Math.min(asked, TOOL_SEARCH_MAX_LIMIT)
        return undefined
      })
      // tool_search lists no servers, so the prompt names them.
      pi.on('before_agent_start', (event) => {
        const sections = event.systemPromptOptions?.sections
        const section = deferredToolsSection(bridge.deferred)
        if (sections && section) sections[DEFERRED_TOOLS_SECTION] = section
      })
    },
  }

  // What a spoken message adds is for the request alone (pi hands the handler a
  // copy of the conversation before each model call): the chat keeps none of it.
  const spokenExtension = {
    name: 'zwrm-spoken',
    factory: (pi) => {
      pi.on('context', (ev) => {
        const note = input?.spoken ? SPOKEN_NOTE : input?.readOut ? CALL_NOTE : ''
        return note ? { messages: withNote(ev.messages, note) } : undefined
      })
    },
  }

  // pi hands the handler a copy of the conversation before each model call.
  const imageLimitExtension = {
    name: 'zwrm-image-limit',
    factory: (pi) => {
      pi.on('context', (ev) => (keepNewestImages(ev.messages) ? { messages: ev.messages } : undefined))
    },
  }

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    // Belt for the platform-managed skill library (#1064): settings.json's
    // skills entry (seeded by init, #1062) normally points here, but the
    // file is user-editable — managed skills must survive its loss.
    ...(hosted
      ? { systemPrompt: hostedSystemPrompt(spec), noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true }
      : { additionalSkillPaths: [pathResolve(home, '.claude/skills')] }),
    // A resumed session runs on this prompt, not the one it began with
    // (#1832): the session file keeps the old one, but pi merges every system
    // message into the current one unless the provider's compat sets
    // supportsMidConvoSystemMessages, which build/pi_models.go never does.
    ...(spec.append_system_prompt ? { appendSystemPrompt: [spec.append_system_prompt] } : {}),
    extensionFactories: [gateExtension, createToolSearchExtension(), toolLoadingExtension, spokenExtension, ...(hosted ? [imageLimitExtension] : [])],
  })
  await resourceLoader.reload()

  // The MCP → pi tools bridge (#1065): connectors + the reserved zwrm
  // session server surface as `mcp__<slug>__<tool>` custom tools, so the
  // gate's escalation matching works unchanged. The native platform tools
  // (the claude driver's `platform` server analog) follow the shared spec
  // gate: sleep/sleep_until on unattended runs, wait_for_task when
  // spec.task_waits (#1911), on runs and chats alike.
  // Built LAST among the fallible construction steps so an earlier throw
  // (resume jail, model resolution, loader) can't leak connected clients.
  const bridge = await buildBridgedTools(spec.mcp_servers, h.log,
    { cwd, harness: 'pi', toolBudgetChars: toolBudgetChars(toolBudgetWindow(resolved.model)) })
  const customTools = [...bridge.tools, ...buildRunTools(s, h, spec)]

  let session
  try {
    const created = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      model: spec.gateway_url ? { ...resolved.model, baseUrl: spec.gateway_url } : resolved.model,
      ...(mapEffort(spec.effort) ? { thinkingLevel: mapEffort(spec.effort) } : {}),
      sessionManager,
      settingsManager,
      resourceLoader,
      ...(customTools.length > 0 ? { customTools } : {}),
      ...(hosted ? hostedToolOptions(customTools) : {}),
    })
    session = created.session
    if (hosted) requireOnlyTools(session.getAllTools().map((t) => t.name), customTools)
    if (created.modelFallbackMessage) h.log(`pi session ${s.id}: ${created.modelFallbackMessage}`)
    // pi registers tool_search inactive, and its session_start (where pi's
    // own MCP support switches it on) fires only from bindExtensions, which
    // this driver does not call. A resumed session also gets back the
    // deferred tools its tool_search calls had loaded.
    if (bridge.deferred.length > 0) {
      const deferredNames = new Set(bridge.tools.filter((t) => t.exposure === 'deferred').map((t) => t.name))
      const loaded = searchLoadedToolNames(session.sessionManager.getBranch(), TOOL_SEARCH)
        .filter((name) => deferredNames.has(name))
      const active = session.getActiveToolNames()
      // An allowlist (hostedToolOptions) makes everything on it active, the
      // deferred tools too.
      const next = [...new Set([...active.filter((name) => !deferredNames.has(name)), TOOL_SEARCH, ...loaded])]
      if (next.length !== active.length || next.some((name) => !active.includes(name))) session.setActiveToolsByName(next)
    }
  } catch (err) {
    bridge.close()
    const e = new Error(`failed to start pi session: ${err?.message || err}`)
    e.status = 502
    throw e
  }

  const stats0 = session.getSessionStats()
  // Session-row cost starts at zero even when the pi session file carries
  // history (resume) — see the cost note in the header.
  // A conversation without a computer goes on in new processes within one
  // session row: what that row already counts is added back.
  const costBaseline = hosted ? (s.costBaseline ??= (stats0.cost || 0) - (spec.hosted.session_cost_usd || 0)) : stats0.cost || 0
  s.sdkSessionId = hosted ? TRANSCRIPT_HANDLE : stats0.sessionFile || ''

  // ---- lifecycle ------------------------------------------------------------
  let closed = false
  let finished = false
  // Set while the daemon retires this harness for a set-up change (#2004):
  // the wind-down then resolves it instead of ending the session.
  let retiring = null
  // The bridged MCP servers' close, which a retire waits out (#2004).
  let bridgeClosed = Promise.resolve()
  // abortGen invalidates in-flight work: an agent cycle started before an
  // interrupt must not emit a result (claude parity: an interrupted turn
  // produces no sdk.result), and a prompt rejection from the abort must not
  // fail the session.
  let abortGen = 0
  // Which message pi works on (#2786). One run can answer several, as pi takes
  // the next queued one within it, so whatever ends a message names its id: the
  // answer itself (input_end on the assistant message), the result of the run
  // that ended on it, or the interrupt (cancelInputs). inputs are the ones pi
  // has yet to take up, input is the one it took up last. A spoken one (#2884) has
  // the model its answer is written on; one that came in during a call, readOut, has
  // its answer marked for the call to read out.
  const inputs = []
  let input = null
  // The end of a run on an error or a cut-off answer, until pi is known not to
  // compact and go on by itself: then it was no result.
  let heldEnd = null
  // Prompts pi still prepares, where abort() doesn't reach them, and messages
  // that came while an interrupt was under way.
  const preparing = new Set()
  const waiting = []
  let interrupting = 0
  // The chat's own model while a spoken message is answered on another.
  let ownModel = null

  // spokenInputModel is the model a spoken message is answered on. The chat keeps
  // its own, which session.setModel would change for good.
  function spokenInputModel() {
    const provider = providerForModel(agentDir, SPOKEN_MODEL)
    const model = provider && modelRuntime.getModel(provider, SPOKEN_MODEL)
    if (!model) {
      throw Object.assign(new Error(`model ${SPOKEN_MODEL} is missing from this session's catalog`), { status: 400 })
    }
    return spokenModel(model, spec.gateway_url)
  }

  // answerOn has pi go on with the model given, or with the chat's own. pi asks
  // for it before every model call, a compaction's and a retry's too.
  function answerOn(model) {
    if (model) {
      ownModel ??= session.model
      session.agent.state.model = model
    } else if (ownModel) {
      session.agent.state.model = ownModel
      ownModel = null
    }
  }

  function idle() {
    answerOn(null)
    h.setState(s, 'idle')
  }

  // In a conversation its people are told that the agent writes its answer (#2913), as
  // soon as it can be known: at the first words of a message that has called no tool. No
  // model says it as it begins (pi knows a message's phase only at its end, and only from
  // an API the gateway doesn't speak), and a conversation is told to write nothing beside
  // its calls. Where the agent may stay silent the words must be more than the beginning
  // of its marker. writing is what the message under way has of that, null once it is
  // told or can't be the answer any more.
  const noReply = spec.hosted?.no_reply || ''
  let writing = null

  function tellWriting(text) {
    const said = text.trim()
    if (writing === null || !said || input?.canceled) return
    writing = null
    s.pusher.emit('answer.writing', input?.id ? { input_id: input.id } : {}, { ephemeral: true })
  }

  function noteWriting(ev) {
    if (writing === null) return
    if (ev?.type === 'toolcall_start') writing = null
    else if (ev?.type === 'text_delta') {
      writing += ev.delta
      if (!noReply.startsWith(writing.trim())) tellWriting(writing)
    }
  }

  let spokenPart = 0
  let turnEnds = 0
  // Per-cycle bookkeeping, stamped at agent_start.
  let cycleGen = 0
  let cycleStartMS = 0
  let cycleStartTurns = 0
  // serial orders the async reactions (result emits, finish) behind the
  // synchronous subscribe callback, preserving event order on the wire.
  let serial = Promise.resolve()
  const chain = (fn) => {
    serial = serial.then(fn).catch((err) => h.log(`pi session ${s.id} reaction failed: ${err?.stack || err}`))
    return serial
  }

  // takeInput notes the message pi takes up: the first with its words, else the
  // next in line, as pi may have expanded them.
  function takeInput(message) {
    const text = typeof message.content === 'string' ? message.content
      : (message.content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('')
    const next = inputs.splice(Math.max(inputs.findIndex((i) => i.text === text), 0), 1)[0]
    // pi goes on to the next message after an answer that was cut off: the run
    // has no result of its own for that one.
    if (input && !input.over && input.last) endInput(runEnd([input.last]))
    input = next || null
    // Behind the result of the one before, where that is still to come.
    chain(() => sayTaken(next))
    answerOn(input?.model)
  }

  // sayTaken tells once that the agent has taken up a message (#2912), before anything it
  // says about it.
  function sayTaken(next) {
    if (!next?.id || next.taken || next.canceled || finished) return
    next.taken = true
    s.pusher.emit('input.taken', inputTaken(next.id, next.clientId))
  }

  function runEnd(messages) {
    return { gen: abortGen, messages, startTurns: cycleStartTurns, startMS: cycleStartMS || Date.now(), input }
  }

  // endInput reports a run's end as the result of the message it was on.
  function endInput(end) {
    if (end.gen !== abortGen) return
    if (end.input) end.input.over = true
    chain(() => emitResult(end))
  }

  // releaseEnd reports a held one: pi doesn't go on with it.
  function releaseEnd() {
    const end = heldEnd
    heldEnd = null
    if (end) endInput(end)
  }

  async function emitResult({ messages, startTurns, startMS, input: ended }) {
    if (finished) return
    const stats = session.getSessionStats()
    const cost = Math.max(0, (stats.cost || 0) - costBaseline)
    const usage = sumAssistantUsage(messages) || stats.tokens
    // A cycle whose final assistant message ended stopReason:'error' is a
    // FAILED turn (#1363): the model call itself died (expired gateway
    // credential, upstream 4xx/5xx) and pi settles without throwing, so the
    // fail() path never sees it. Recording it as subtype=success with an
    // empty result is the #1149 silent-failure shape — the CP shows a green
    // "Turn completed" over a chat that returned nothing. The claude error
    // subtype keeps the CP contract: preview is not overwritten, the
    // dashboard renders an error result carrying the reason.
    const turnError = turnErrorMessage(messages)
    s.lastResult = {
      subtype: turnError ? 'error_during_execution' : 'success',
      duration_ms: Date.now() - startMS,
      num_turns: Math.max(1, turnEnds - startTurns),
      total_cost_usd: cost,
      usage: usagePayload(usage),
    }
    // Durability before observability: the CP tears the VM down on
    // sdk.result for session-plane runs (#888); the pi session file must
    // survive that.
    await h.syncToDisk()
    s.pusher.emit('sdk.result', {
      ...resultPayload({
        subtype: s.lastResult.subtype,
        resultText: turnError || lastAssistantText(messages),
        costUSD: cost,
        usage,
        numTurns: s.lastResult.num_turns,
        durationMS: s.lastResult.duration_ms,
      }),
      ...(ended?.id ? { input_id: ended.id } : {}),
    })
    // Context usage (#1553): the last assistant call's request size (its
    // input plus cache reads/writes plus output) against the model's window.
    const last = (messages || []).findLast((m) => m?.role === 'assistant' && m.usage)
    const contextUsage = last ? contextUsagePayload(contextTokensFromUsage(usagePayload(last.usage)), session.model?.contextWindow) : null
    if (contextUsage) s.pusher.emit('context.usage', contextUsage, { turnId: null })
  }

  async function finish() {
    if (finished) return
    finished = true
    unsubscribe()
    bridgeClosed = bridge.close()
    try { session.dispose() } catch {}
    await h.syncToDisk()
    if (retiring) return retiring.resolve()
    s.state = 'ended'
    s.pusher.emit('session.ended', { sdk_session_id: s.sdkSessionId, last_result: s.lastResult })
  }

  async function fail(err) {
    if (finished) return
    finished = true
    unsubscribe()
    bridgeClosed = bridge.close()
    try { session.dispose() } catch {}
    h.log(`pi session ${s.id} failed: ${err?.stack || err}`)
    const c = classifyPiError(err, session.model?.provider ?? piProvider)
    await h.syncToDisk()
    // Failing on its way out of a set-up change, it is out all the same.
    if (retiring) return retiring.resolve()
    s.state = 'error'
    s.pusher.emit('session.error', { message: c.message, cause: c.cause, detail: c.detail })
  }

  // Manual compaction in flight (#1553).
  let compacting = false
  function compactionTokens(result) {
    return {
      ...(Number.isFinite(result?.tokensBefore) ? { pre_tokens: result.tokensBefore } : {}),
      ...(Number.isFinite(result?.estimatedTokensAfter) ? { post_tokens: result.estimatedTokensAfter } : {}),
    }
  }

  // Context usage after a compaction (#2093): pi's own estimate of what is
  // left, against the model's window, so the reading drops at once rather
  // than at the next turn's end.
  function emitCompactedUsage(result) {
    const usage = contextUsagePayload(result?.estimatedTokensAfter, session.model?.contextWindow)
    if (usage) s.pusher.emit('context.usage', usage, { turnId: null })
  }

  // What a host that dies mid-answer would lose is kept to the model call
  // under way (#2474): the question and each finished round of tools are
  // saved as they come, without holding the turn up.
  function saveProgress() {
    if (hosted) void hosted.save().catch((err) => h.log(`saving the conversation failed: ${err?.message || err}`))
  }

  const unsubscribe = session.subscribe((ev) => {
    try {
      switch (ev.type) {
        case 'agent_start':
          releaseEnd()
          cycleGen = abortGen
          cycleStartMS = Date.now()
          cycleStartTurns = turnEnds
          break
        case 'message_start':
          if (ev.message?.role === 'user') takeInput(ev.message)
          else if (ev.message?.role === 'assistant') writing = spec.hosted?.says_writing ? '' : null
          break
        case 'message_update': {
          noteWriting(ev.assistantMessageEvent)
          const p = partialPayload(ev.assistantMessageEvent)
          // Read out as it comes. Partials may be shed under pressure: a gap in
          // voice_part has the call wait for this message's durable text.
          if (p && input?.spoken) Object.assign(p, { input_id: input.id, voice_part: ++spokenPart })
          if (p) s.pusher.emit('sdk.partial', p, { ephemeral: true })
          break
        }
        case 'message_end':
          // pi adds the message to the conversation after telling about it.
          if (ev.message?.role === 'user') setImmediate(saveProgress)
          if (ev.message?.role === 'assistant') {
            sayTaken(input)
            const payload = assistantPayload(ev.message)
            spokenPart = 0
            if (input?.id) payload.input_id = input.id
            if (input?.readOut) payload.read_out = true
            if (input && !input.canceled) {
              input.last = ev.message
              // Complete and calling no tool: pi never goes on with it.
              if (ev.message.stopReason === 'stop' && !ev.message.content?.some((c) => c?.type === 'toolCall')) {
                input.over = true
                payload.input_end = 'answered'
                // One as short as the marker's beginning, or that came in one piece.
                const text = ev.message.content.filter((c) => c?.type === 'text').map((c) => c.text).join('')
                if (text.trim() !== noReply) tellWriting(text)
              }
            }
            // An errored call that produced no content at all has nothing
            // the timeline can render — it used to surface as a raw-JSON
            // fallback card (#1363). Drop it: the failure reaches the user
            // through the error result emitResult builds from the same
            // message. Partial content (text streamed before the failure)
            // still ships, carrying error_message.
            if (payload.message.content.length > 0 || ev.message.stopReason !== 'error') {
              s.pusher.emit('sdk.assistant', payload)
            }
          }
          break
        case 'turn_end':
          turnEnds++
          if (Array.isArray(ev.toolResults) && ev.toolResults.length > 0) {
            s.pusher.emit('sdk.user', toolResultsPayload(ev.toolResults))
          }
          saveProgress()
          break
        case 'agent_end': {
          if (ev.willRetry) break // the SDK retries this cycle; not a result
          if (cycleGen !== abortGen) break // interrupted cycle: no result (claude parity)
          const end = runEnd(ev.messages || [])
          const stop = end.messages.findLast((m) => m?.role === 'assistant')?.stopReason
          if (stop === 'error' || stop === 'length') heldEnd = end
          else endInput(end)
          break
        }
        case 'agent_settled':
          releaseEnd()
          // The SDK's own "nothing left to do": no active run, retry, or
          // queued continuation. Chained behind any pending result emit.
          chain(async () => {
            if (finished) return
            if (closed || s.ending) return finish()
            // What came after the result, such as a compaction.
            if (hosted) await h.syncToDisk()
            // A message taken while the result was being saved has started a
            // run of its own by now, which reports idle itself.
            if (!session.isIdle || preparing.size > 0 || waiting.length > 0) return
            idle()
          })
          break
        case 'compaction_end': {
          // pi's automatic (context-window) and overflow compactions
          // (#1553); a manual one is the compact() call's own result and is
          // recorded by the daemon.
          // The driver's own compact() is the only source of a manual one
          // (the platform reserves /compact on every text route).
          if (compacting) break
          // After an overflow or a cut-off answer pi goes on with the same
          // message, unless the compaction failed.
          if (ev.willRetry) heldEnd = null
          else releaseEnd()
          if (ev.aborted || ev.errorMessage) {
            h.log(`pi compaction (${ev.reason}) did not complete: ${ev.errorMessage || 'aborted'}`)
            break
          }
          s.pusher.emit('context.compacted', { trigger: 'auto', ...compactionTokens(ev.result) })
          // Behind the turn's own result on the chain: a compaction at the
          // end of a run lands after agent_end, and its smaller reading must
          // not be overtaken by the result's, which waits on a disk sync.
          chain(() => emitCompactedUsage(ev.result))
          break
        }
        default:
          // pi-internal events (queue_update, entry_appended, …) drive
          // nothing here; forwarding untranslated shapes would put
          // unreadable payloads in the durable timeline.
      }
    } catch (err) {
      h.log(`pi event translation failed (${ev?.type}): ${err?.stack || err}`)
    }
  })

  // doPrompt delivers a message: pi starts a run with it, or queues it behind
  // the one under way (followUp, which it ignores while idle). Until pi has done
  // either, abort() doesn't reach it, so a message canceled meanwhile is stopped
  // as soon as it starts; one queued by then is cleared by interrupt().
  function doPrompt(next) {
    const myGen = abortGen
    inputs.push(next)
    let prepared
    const ready = new Promise((resolve) => { prepared = resolve })
    preparing.add(ready)
    const done = () => { preparing.delete(ready); prepared() }
    return session.prompt(next.text, {
      streamingBehavior: 'followUp',
      preflightResult: (status) => {
        done()
        if (status === 'started' && next.canceled) void session.abort()
        if (status === 'queued') {
          next.queued = true
          if (next.canceled) requeue()
        }
        if (status === 'handled') {
          if (inputs.includes(next)) inputs.splice(inputs.indexOf(next), 1)
          chain(() => sayTaken(next))
          chain(() => { if (!finished && session.isIdle && preparing.size === 0) idle() })
        }
      },
    }).catch((err) => {
      done()
      if (abortGen === myGen && !finished) chain(() => fail(err))
    })
  }

  // again is a message as it is given to pi once more.
  const again = ({ id, clientId, text, spoken, model, readOut, taken }) => ({ id, clientId, text, spoken, model, readOut, taken })

  // requeue takes what was canceled out of pi's queue, which it only clears whole.
  function requeue() {
    session.clearQueue()
    for (const next of inputs.filter((i) => i.queued)) {
      inputs.splice(inputs.indexOf(next), 1)
      void doPrompt(again(next))
    }
  }

  // cancelInputs gives up every message that hasn't come to its end: the one pi
  // works on and those behind it, and returns their ids. Nothing of them runs
  // later. With an id only that one, and the others wait for the interrupt.
  function cancelInputs(only = '') {
    abortGen++
    heldEnd = null
    const open = [...(input && !input.over ? [input] : []), ...inputs.splice(0), ...waiting.splice(0)]
    for (const i of open) i.over = i.canceled = true
    session.clearQueue()
    if (only) waiting.push(...open.filter((i) => i.id !== only).map(again))
    return open.filter((i) => !only || i.id === only).map((i) => i.id).filter(Boolean)
  }

  return {
    harness: 'pi',
    // input.taken is this driver's to emit: a message waits for the answer under way.
    saysTaken: true,

    start() {
      // Mirrors claude's init ordering: session.started is emitted by the
      // caller first, then the init event that carries the resume handle.
      s.pusher.emit('sdk.system', initPayload(s.sdkSessionId, resolved.model.id))
    },

    // Manual compaction (#1553): pi's own compact(), which takes custom
    // instructions and reports the token counts it measured.
    async compact({ instructions } = {}) {
      if (compacting) throw Object.assign(new Error('a compaction is already in flight'), { status: 409 })
      compacting = true
      try {
        const result = await session.compact(instructions || undefined)
        const payload = { trigger: 'manual', ...(instructions ? { instructions } : {}), ...compactionTokens(result) }
        // Explicit null: a compaction is not a turn (the daemon syncs
        // before answering).
        s.pusher.emit('context.compacted', payload, { turnId: null })
        emitCompactedUsage(result)
        return payload
      } catch (err) {
        const message = String(err?.message || err)
        // pi refuses an empty or already-compacted context the way the
        // claude CLI does: nothing happened, the caller's 409, not ours.
        const nothing = /nothing to compact|already compacted/i.test(message)
        const e = new Error(nothing ? `the harness did not compact: ${message}` : `pi compaction failed: ${message}`)
        e.status = nothing ? 409 : 502
        throw e
      } finally {
        compacting = false
      }
    },

    queueMessage(text, id = '', { spoken = false, readOut = false, clientId = '' } = {}) {
      if (closed || finished) return false
      const next = { id, clientId, text, readOut, ...(spoken ? { spoken, model: spokenInputModel() } : {}) }
      // One that waits behind a request leaves the session waiting for its answer.
      if (s.state !== 'blocked' || s.pending.size === 0 && s.parks.size === 0) h.setState(s, 'working')
      // Queued now, it would go with what the interrupt clears.
      if (interrupting > 0) waiting.push(next)
      else void doPrompt(next)
      return true
    },

    cancelInputs,

    // answersInput says whether a message is the one being answered, or about to be. One
    // that waits behind another isn't.
    answersInput: (id) => Boolean(id) && (input && !input.over ? input.id === id : inputs[0]?.id === id && !inputs[0].queued),

    // With an id, only that message is given up, and those behind it follow.
    async interrupt(only = '') {
      interrupting++
      cancelInputs(only)
      // The SDK awaits extension handlers unconditionally — a pending gate
      // promise would deadlock abort()'s wait-for-idle. Cancel them first
      // (emits the same permission.decision cancel events as claude's
      // abort-signal listeners).
      h.cancelPendingPermissions(s, 'interrupted')
      try {
        await session.abort()
        // One pi was still preparing either starts, and is stopped, or joins
        // the queue by then.
        if (preparing.size > 0) {
          await Promise.race([Promise.all(preparing), new Promise((resolve) => setTimeout(resolve, PREPARE_WAIT_MS).unref())])
          session.clearQueue()
          await session.abort()
        }
      } catch (err) {
        h.log(`pi interrupt failed: ${err?.message || err}`)
      }
      await h.syncToDisk()
      if (--interrupting > 0 || finished) return
      if (waiting.length > 0) {
        // Their turn may have been closed with the one interrupted.
        h.setState(s, 'working')
        for (const next of waiting.splice(0)) void doPrompt(next)
      } else if (session.isIdle && preparing.size === 0) idle()
    },

    async setPermissionMode(newMode) {
      if (!SUPPORTED_PERMISSION_MODES.has(newMode)) {
        const e = new Error(`the pi harness supports permission modes 'default' and 'bypassPermissions', not '${newMode}'`)
        e.status = 400
        throw e
      }
      mode = newMode
    },

    beginEnd() {
      closed = true
      if (session.isIdle) chain(finish)
      // else agent_settled finishes the wind-down.
    },

    // A set-up change (#2004), between turns: the SDK session is disposed as
    // on End, but the daemon's session carries on — no terminal state or
    // event. Resolves once the session file is synced and the bridged
    // servers are gone.
    async retire() {
      const done = new Promise((resolve) => { retiring = { resolve } })
      closed = true
      if (finished) retiring.resolve()
      else if (session.isIdle) chain(finish)
      await done
      await bridgeClosed
    },

    // A retire that won't finish (#2004): pi runs in-process, so stopping it
    // is aborting and disposing its session, without waiting on the chain a
    // stuck reaction may be holding.
    forceStop() {
      closed = true
      abortGen++
      if (!finished) {
        finished = true
        unsubscribe()
        bridgeClosed = bridge.close()
        Promise.resolve().then(() => session.abort()).catch(() => {})
        try { session.dispose() } catch {}
      }
      retiring?.resolve()
    },

    async shutdownStop() {
      closed = true
      abortGen++
      // Server shutdown cancels pending permissions before calling us; the
      // abort below then has nothing to deadlock on.
      try {
        await session.abort()
      } catch {
        // best-effort
      }
      chain(finish)
      await serial
    },
  }
}

// hostedToolOptions keeps a session without a computer (#2474) to the tools
// it was given: pi registers nothing else, its own read, bash, edit and write
// included. tool_search only loads definitions of those same tools.
export function hostedToolOptions(customTools) {
  if (customTools.length === 0) return { noTools: 'all' }
  const names = customTools.map((t) => t.name)
  if (customTools.some((t) => t.exposure === 'deferred')) names.push(TOOL_SEARCH)
  return { tools: names }
}

// requireOnlyTools refuses to run a session that has a tool nobody gave it:
// what pi registers changes with its versions, and this is the boundary.
export function requireOnlyTools(registered, customTools) {
  const given = new Set([...customTools.map((t) => t.name), TOOL_SEARCH])
  const extra = registered.filter((name) => !given.has(name))
  if (extra.length > 0) throw new Error(`the harness registered tools this session was not given: ${extra.join(', ')}`)
}
