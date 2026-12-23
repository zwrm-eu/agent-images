// A session's process without a harness: it takes a session, after
// FAKE_DELAY_MS, and knows a bearer for its tools, `tools-of-<session>`.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'

const config = JSON.parse(readFileSync(process.env.ZWRM_AGENTD_CONFIG, 'utf8'))
let spec = null
createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  const send = (status, o) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)) }
  const token = req.headers.authorization.slice(7)
  if (req.url.startsWith('/v1/platform-tools/')) return token === `tools-of-${spec?.session_id}` ? send(200, { session: spec.session_id, path: req.url, body }) : send(401, { error: 'unauthorized' })
  if (token !== config.token) return send(401, { error: 'unauthorized' })
  if (req.url === '/healthz') return send(200, { ok: true, version: '0', caps: [], harness_modes: { claude: null, pi: null, codex: null, opencode: null }, state: spec ? 'idle' : null, harness: spec?.harness ?? null, sdk_session_id: spec?.resume_sdk_session_id ?? null })
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_DELAY_MS) || 0))
  spec = JSON.parse(body)
  process.send({ bearer: `tools-of-${spec.session_id}` })
  send(201, { session_id: spec.session_id, state: 'idle' })
}).listen(config.socket)
process.on('disconnect', () => process.exit(0))
