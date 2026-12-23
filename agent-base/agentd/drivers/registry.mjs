// The ONE table of harnesses this daemon build can host (#1160).
//
// Everything harness-shaped derives from DRIVERS: the set of accepted
// `spec.harness` values, the harness capabilities advertised on /healthz, the
// construct dispatch, and the per-harness permission-mode policy enforced at
// session create and on the pre-seed stub. It exists because those used to be
// hand-synced lists, and they drifted: the seed-gate's deferred construction
// still branched pi-or-claude after #1088 added codex, so every codex session
// on a fresh workspace silently ran the CLAUDE harness and surfaced to users
// as an OpenAI model id rejected by Anthropic with 404 model_not_found.
// Deriving from one table makes an advertised-but-undispatched harness
// impossible by construction. Adding a harness is ONE entry here.
//
// ZWRM_AGENTD_HARNESSES (comma-separated) keeps a process to some of them: a
// process on a session host (#2474) runs pi only, and what it doesn't import
// is memory every conversation would otherwise pay for. Unset is all of them.
import { unsupportedMode } from '../create-spec.mjs'

const wanted = process.env.ZWRM_AGENTD_HARNESSES?.split(',')
const load = (name) => (!wanted || wanted.includes(name) ? import(`./${name}.mjs`) : null)
const [claude, pi, codex, opencode] = await Promise.all(['claude', 'pi', 'codex', 'opencode'].map(load))

// modes: the permission modes the harness can host, owned and exported by the
// driver module itself so this table cannot disagree with what construction
// enforces. null = every platform mode (claude, the harness that has always
// accepted them all).
export const DRIVERS = {
  ...(claude && { claude: { construct: claude.createClaudeDriver, modes: null } }),
  ...(pi && { pi: { construct: pi.createPiDriver, modes: pi.SUPPORTED_PERMISSION_MODES } }),
  ...(codex && { codex: { construct: codex.createCodexDriver, modes: codex.SUPPORTED_PERMISSION_MODES } }),
  ...(opencode && { opencode: { construct: opencode.createOpenCodeDriver, modes: opencode.SUPPORTED_PERMISSION_MODES } }),
}

export const HARNESSES = new Set(Object.keys(DRIVERS))

// The same policies as plain data, for whoever checks a spec (create-spec.mjs)
// without having loaded the drivers.
export const HARNESS_MODES = Object.fromEntries(Object.entries(DRIVERS).map(([h, { modes }]) => [h, modes && [...modes]]))

// The harness capabilities for /healthz caps. claude has none: every daemon
// build has always hosted it, so state.HarnessDaemonCap returns "" and the
// control plane never gates on it. Every other harness advertises a cap named
// after itself — the CP side (state.harnessFacts DaemonCap) relies on that.
export const HARNESS_CAPS = Object.keys(DRIVERS).filter((h) => h !== 'claude')

// unsupportedPermissionMode builds the same client-facing 400 the drivers
// throw, for the callers that must reject a mode BEFORE construction runs
// (session create, the pre-seed stub). Accepting there and rejecting in the
// driver turns a clean 400 into an asynchronous session kill.
export function unsupportedPermissionMode(harness, mode) {
  return unsupportedMode(harness, HARNESS_MODES[harness], mode)
}
