import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { browserLogin, loadBrowserLogin } from '../browser-login.mjs'
import { withImageServers } from '../image-mcp.mjs'

const LOGIN = { session_id: 's-1', sites: ['https://a.example'], username: 'u', password: 'p w' }

async function withSocket(answer, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'login-'))
  const got = []
  const srv = createServer((c) => c.on('error', () => {}).on('data', (d) => { got.push(String(d)); answer(c) }))
  await new Promise((r) => srv.listen(path.join(dir, 's-1.sock'), r))
  try { await fn(dir, got) } finally { srv.close(); await rm(dir, { recursive: true, force: true }) }
}

test('no manifest or a bad one: no logins', async () => {
  assert.equal(await loadBrowserLogin('/nonexistent/browser-login.json'), null)
  const dir = await mkdtemp(path.join(tmpdir(), 'login-'))
  try {
    const file = path.join(dir, 'm.json')
    await writeFile(file, '{"sockets":"rel"}')
    assert.equal(await loadBrowserLogin(file), null)
    await writeFile(file, '{"sockets":"/tmp/x"}')
    assert.equal(await loadBrowserLogin(file), '/tmp/x')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('hands the login to its session and passes on only the known fields', async () => {
  await withSocket((c) => c.end('{"status":"sent","site":"https://a.example","stayed":true,"password":"p w"}\n'), async (dir, got) => {
    assert.deepEqual(await browserLogin(dir, LOGIN), { status: 'sent', site: 'https://a.example', stayed: true })
    assert.deepEqual(JSON.parse(got[0]), { sites: LOGIN.sites, username: 'u', password: 'p w' })
    assert.deepEqual(await browserLogin(dir, { ...LOGIN, session_id: 'other' }), { status: 'no_page' })
    await assert.rejects(browserLogin(dir, { ...LOGIN, session_id: '../s-1' }), (e) => e.status === 400)
  })
})

test('an answer that is none, or never comes, is failed', async () => {
  await withSocket((c) => c.end('oops'), async (dir) => assert.deepEqual(await browserLogin(dir, LOGIN), { status: 'failed' }))
  await withSocket(() => {}, async (dir) => assert.deepEqual(await browserLogin(dir, LOGIN, 50), { status: 'failed' }))
})

test("an image's servers know their session", () => {
  const image = { servers: { browser: { type: 'stdio', command: '/b', env: { DISPLAY: ':99' } } }, escalate: [] }
  assert.deepEqual(withImageServers({ session_id: 's-1' }, image).mcp_servers.browser.env, { DISPLAY: ':99', ZWRM_SESSION_ID: 's-1' })
})
