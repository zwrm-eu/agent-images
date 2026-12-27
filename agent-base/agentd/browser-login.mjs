// Signing in on the browser of an image that has one (its session tool use_login): the
// control plane sends a login the agent keeps, and the process in front of the
// session's browser types it into the open page. The agent gets neither the password
// nor this request; agent-base has no browser, so nothing here is reachable there.
//
// The image declares it in LOGIN_MANIFEST:
//
//   { "sockets": "/tmp/.zwrm-browser-login" }   // <session id>.sock in there
//
// and answers one line {"sites", "username", "password"} with one line
// {"status", "site"?, "stayed"?}. Nothing of a request is ever logged.

import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import path from 'node:path'

export const LOGIN_MANIFEST = '/etc/zwrm/browser-login.json'
const ANSWER_TIMEOUT_MS = 45_000
const MAX_ANSWER = 4096

// loadBrowserLogin is the directory of the sockets, or null when the image takes no
// logins (the normal case).
export async function loadBrowserLogin(file = LOGIN_MANIFEST, log = () => {}) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (err) {
    if (err?.code !== 'ENOENT') log(`browser login: cannot read ${file}: ${err?.message || err}`)
    return null
  }
  try {
    const { sockets } = JSON.parse(text)
    if (typeof sockets !== 'string' || !path.isAbsolute(sockets)) throw new Error('sockets must be an absolute path')
    return sockets
  } catch (err) {
    log(`browser login: ignoring ${file}: ${err?.message || err}`)
    return null
  }
}

// browserLogin hands one login over and returns what became of it: a status, never more
// than the fields named above. A session whose browser isn't running has no page.
export function browserLogin(sockets, { session_id: session, sites, username, password } = {}, timeout = ANSWER_TIMEOUT_MS) {
  if (typeof session !== 'string' || !/^[\w-]{1,64}$/.test(session)) {
    return Promise.reject(Object.assign(new Error('session_id is required'), { status: 400 }))
  }
  return new Promise((resolve) => {
    let text = ''
    const conn = connect(path.join(sockets, `${session}.sock`))
    const done = (answer) => {
      clearTimeout(timer)
      conn.destroy()
      resolve(answer)
    }
    const timer = setTimeout(() => done({ status: 'failed' }), timeout)
    conn.setEncoding('utf8')
    conn.on('connect', () => conn.write(JSON.stringify({ sites, username, password }) + '\n'))
    conn.on('error', (err) => done({ status: err.code === 'ENOENT' || err.code === 'ECONNREFUSED' ? 'no_page' : 'failed' }))
    conn.on('data', (chunk) => {
      text += chunk
      if (text.length > MAX_ANSWER) done({ status: 'failed' })
    })
    conn.on('close', () => {
      try {
        const { status, site, stayed } = JSON.parse(text)
        if (typeof status !== 'string') throw new Error('no status')
        done({ status, ...(typeof site === 'string' ? { site } : {}), ...(stayed === true ? { stayed } : {}) })
      } catch {
        done({ status: 'failed' })
      }
    })
  })
}
