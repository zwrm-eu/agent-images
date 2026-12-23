// What a session create must say, asked before anything is started for it: by the
// front of an agent's computer (front.mjs), which knows every harness the
// computer can host, and by a session's process (server.mjs), which may have
// loaded only one.

import { badRequest } from './http-api.mjs'
import { TOOL_POLICIES } from './drivers/tool-policy.mjs'

export const PERMISSION_MODES = new Set(['default', 'acceptEdits', 'plan', 'bypassPermissions'])

export function unsupportedMode(harness, supported, mode) {
  return badRequest(`the ${harness} harness supports permission modes ${supported.map((m) => `'${m}'`).join(' and ')}, not '${mode}'`)
}

// checkCreate throws the 400 for a spec that can't be a session. modes are the
// harnesses that can be hosted, each with the permission modes it supports, or
// null for all of them; hosted says whether this is a session host's process.
export function checkCreate(spec, { modes, hosted = false }) {
  for (const f of ['session_id', 'callback_url']) {
    if (typeof spec[f] !== 'string' || spec[f] === '') throw badRequest(`missing ${f}`)
  }
  // Fail fast on an unusable callback: otherwise the session starts fine and
  // every event push just dies in the background retry loop.
  let cbURL
  try {
    cbURL = new URL(spec.callback_url)
  } catch {
    throw badRequest('invalid callback_url')
  }
  if (cbURL.protocol !== 'http:' && cbURL.protocol !== 'https:') {
    throw badRequest('callback_url must be http(s)')
  }
  if (spec.permission_mode && !PERMISSION_MODES.has(spec.permission_mode)) {
    throw badRequest(`invalid permission_mode ${spec.permission_mode}`)
  }
  if (Boolean(hosted) !== Boolean(spec.hosted)) {
    throw badRequest(hosted ? 'this process hosts only conversations without a computer' : 'this daemon runs on an agent computer and hosts no other conversations')
  }
  if (hosted && (spec.harness !== 'pi' || typeof spec.hosted.transcript_url !== 'string' || typeof spec.hosted.pi_models !== 'string')) {
    throw badRequest('a conversation without a computer needs the pi harness, transcript_url and pi_models')
  }
  // Empty stays claude: the control plane genuinely sends nothing for it
  // (there is no "claude" row in state.harnessFacts, so SessionHarness returns
  // "" and `omitempty` drops the field). A NON-EMPTY unknown value means the
  // control plane asked for a harness this build cannot host, and the caller's
  // HarnessDaemonCap gate should have caught it. Refuse naming the fix —
  // quietly substituting claude runs the wrong harness on the wrong
  // credentials, which is exactly how a codex session reached Anthropic with
  // an OpenAI model id and came back 404 model_not_found (#1160).
  // Tool policy (#1330): reject an unknown value or a harness whose driver
  // does not enforce it, at create time — accepting and then running the
  // session unrestricted would defeat the policy's whole point. Only the pi
  // driver's gate consults spec.tool_policy today.
  if (spec.tool_policy && !TOOL_POLICIES.has(spec.tool_policy)) {
    throw badRequest(`unknown tool_policy '${spec.tool_policy}' (known: ${[...TOOL_POLICIES].join(', ')})`)
  }
  if (spec.tool_policy && spec.harness !== 'pi') {
    throw badRequest(`tool_policy is only enforced on the pi harness, not '${spec.harness || 'claude'}'`)
  }
  if (spec.harness && !Object.hasOwn(modes, spec.harness)) {
    throw badRequest(
      `this daemon build cannot host the '${spec.harness}' harness ` +
      `(hosts: ${Object.keys(modes).join(', ')}); the VM needs a current agent-base image`,
    )
  }
  // Per-harness mode policy, at create time for BOTH seed states: without this
  // an unsupported mode 400s synchronously on a seeded workspace but 201s on a
  // seeding one and kills the session minutes later when the deferred
  // construction rejects it — after a workspace/VM was already spent.
  const supported = modes[spec.harness || 'claude']
  if (supported && spec.permission_mode && !supported.includes(spec.permission_mode)) {
    throw unsupportedMode(spec.harness, supported, spec.permission_mode)
  }
}
