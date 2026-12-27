// The daemon's routes about the computer as a whole and not one session of it:
// its files, the skills on it, its desktop and its memory. The front serves
// them itself (front.mjs), once, however many sessions run.

import { createReadStream, createWriteStream, readFileSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname, resolve as pathResolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { browserLogin, loadBrowserLogin } from './browser-login.mjs'
import { desktopStatus, loadDesktop, relayVNC, startDesktop, writeControl } from './desktop.mjs'
import { searchWorkspaceFiles } from './file-search.mjs'
import { badRequest, readBody } from './http-api.mjs'
import { loadImageMCPServers } from './image-mcp.mjs'
import { seedState } from './seedgate.mjs'
import { log, send } from './slots.mjs'
import { byteRange, UploadCounter, uploadBudget, volumeFullError } from './workspace-files.mjs'

// computerState is what /healthz says of the computer.
export async function computerState() {
  return {
    // 'clear' | 'seeding' | 'failed' — the harness spawn gate (#1136).
    // Informational: the CP never blocks on it, but it explains a session
    // that answers healthz yet sits in 'starting'.
    home_seed: await seedState(),
    // Image-declared MCP server slugs (#1676), e.g. ['browser',
    // 'computer'] on the browser template; [] on agent-base.
    image_mcp_servers: Object.keys((await loadImageMCPServers(process.env.ZWRM_MCP_DIR || undefined)).servers),
    desktop: (await loadDesktop(process.env.ZWRM_DESKTOP_MANIFEST || undefined)) !== null,
    // The image's browser takes logins (POST /browser-login).
    browser_login: (await loadBrowserLogin(process.env.ZWRM_BROWSER_LOGIN_MANIFEST || undefined)) !== null,
  }
}

// ---- Workspace file API (#732) -----------------------------------------------------
//
// List / read / write files under $HOME so the control plane can inspect a
// workspace and collect run deliverables. Raw byte streams (not JSON-base64)
// so large files never buffer in memory; MAX_FILE_BYTES caps writes separately
// from the 1MB JSON body cap. Paths are relative to $HOME and jailed there:
// the CP guards traversal too, but this daemon is the last line — resolve the
// path (and its nearest existing ancestor's realpath, so a symlink inside the
// workspace can't point the write outside) and require it stays under $HOME.

const MAX_FILE_BYTES = 100 * 1024 * 1024
const FILES_ROOT = process.env.HOME || '/home/agent'

// resolveJailed maps a caller-supplied relative path into FILES_ROOT, throwing
// 400 on any escape. Follows the nearest EXISTING ancestor's symlinks (via
// realpath) so `outputs -> /etc` style links can't relocate the operation.
async function resolveJailed(rel) {
  if (typeof rel !== 'string' || rel === '') throw badRequest('path is required')
  if (rel.includes('\0')) throw badRequest('invalid path')
  const abs = pathResolve(FILES_ROOT, rel)
  const root = pathResolve(FILES_ROOT)
  if (abs !== root && !abs.startsWith(root + '/')) throw badRequest('path escapes the workspace')
  // Walk up to the nearest existing ancestor and realpath it: a symlinked
  // directory segment must still land inside the jail.
  let probe = abs
  for (;;) {
    try {
      const real = await realpath(probe)
      if (real !== root && !real.startsWith(root + '/')) throw badRequest('path escapes the workspace')
      break
    } catch (err) {
      if (err?.status) throw err
      if (err?.code !== 'ENOENT') throw err
      const parent = dirname(probe)
      if (parent === probe) break
      probe = parent
    }
  }
  return abs
}

function fileType(st) {
  if (st.isSymbolicLink()) return 'symlink'
  if (st.isDirectory()) return 'dir'
  if (st.isFile()) return 'file'
  return 'other'
}

async function handleFileList(res, abs, rel) {
  const names = (await readdir(abs)).sort()
  const entries = []
  for (const name of names) {
    try {
      const st = await lstat(pathResolve(abs, name))
      entries.push({
        name,
        path: rel === '.' ? name : `${rel.replace(/\/+$/, '')}/${name}`,
        type: fileType(st),
        size: st.size,
        modified: st.mtime.toISOString(),
      })
    } catch {
      // dangling symlink or concurrent delete — skip, like sandboxd does
    }
  }
  return send(res, 200, { entries })
}

async function handleFileSearch(res, rootAbs, rootRel, query, extensions, basenames) {
  const entries = await searchWorkspaceFiles(rootAbs, rootRel, query, extensions, basenames)
  return send(res, 200, { entries })
}

async function handleFileRead(req, res, abs) {
  const st = await lstat(abs)
  if (st.isDirectory()) throw badRequest('path is a directory (use list=true)')
  if (!st.isFile()) throw badRequest('not a regular file')
  // One byte range at most (#1666): the control plane reads just the head of
  // each chat attachment, over a connection it can then reuse.
  const range = byteRange(req.headers.range, st.size)
  const headers = { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' }
  if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${st.size}`
  headers['content-length'] = String(range ? range.end - range.start + 1 : st.size)
  res.writeHead(range ? 206 : 200, headers)
  try {
    await pipeline(createReadStream(abs, range ?? {}), res)
  } catch {
    // Headers are already out — a JSON error is impossible. Kill the socket
    // so the short body vs content-length surfaces as an error client-side.
    res.destroy()
  }
}

async function handleFileWrite(req, res, abs, keepFree) {
  // A user's upload stops short of filling the volume (#1666, see
  // MIN_FREE_BYTES), and one that finds it past the reserve is refused
  // before anything is created on it.
  if (keepFree) {
    const budget = await uploadBudget(FILES_ROOT)
    if (budget < 0) throw volumeFullError(budget)
  }
  await mkdir(dirname(abs), { recursive: true })
  // Write to a sibling temp file and rename into place on success: a failed
  // or oversized upload can neither leave a truncated file behind nor destroy
  // the pre-existing content it was replacing. pipeline() wires error events
  // on every stream (no hang on a disk-full write error) and destroys them
  // all on failure.
  const tmp = `${abs}.zwrm-tmp-${randomUUID().slice(0, 8)}`
  const counter = new UploadCounter({ maxBytes: MAX_FILE_BYTES, keepFree, root: FILES_ROOT })
  try {
    await pipeline(req, counter, createWriteStream(tmp, { mode: 0o644, flags: 'wx' }))
    if (counter.refused) throw counter.refused
    await rename(tmp, abs)
  } catch (err) {
    try { await unlink(tmp) } catch {}
    throw err
  }
  return send(res, 200, { bytes_written: counter.size })
}

async function handleFileDelete(res, abs, recursive) {
  // Deleting the workspace home itself is never what a caller means. Guard on
  // the RESOLVED path, not the raw string: './', 'foo/..', '.' all normalize
  // to FILES_ROOT and would otherwise slip past a string comparison into
  // rm(root, {recursive}).
  if (abs === pathResolve(FILES_ROOT)) throw badRequest('refusing to delete the workspace root')
  const st = await lstat(abs) // 404s via ENOENT if absent
  if (st.isDirectory() && !recursive) throw badRequest('path is a directory (use recursive=true)')
  await rm(abs, { recursive, force: false })
  return send(res, 200, { deleted: true })
}

async function handleFiles(req, res, url) {
  const rel = url.searchParams.get('path') || '.'
  const abs = await resolveJailed(rel)
  try {
    if (req.method === 'GET' && url.searchParams.get('list') === 'true' && url.searchParams.get('search')) {
      return await handleFileSearch(
        res, abs, rel, url.searchParams.get('search'),
        url.searchParams.get('extensions') || '', url.searchParams.get('basenames') || '',
      )
    }
    if (req.method === 'GET' && url.searchParams.get('list') === 'true') return await handleFileList(res, abs, rel)
    if (req.method === 'GET') return await handleFileRead(req, res, abs)
    if (req.method === 'PUT') return await handleFileWrite(req, res, abs, url.searchParams.get('keep_free') === 'true')
    if (req.method === 'DELETE') return await handleFileDelete(res, abs, url.searchParams.get('recursive') === 'true')
  } catch (err) {
    if (err?.code === 'ENOENT') return send(res, 404, { error: 'no such file or directory' })
    if (err?.code === 'EACCES' || err?.code === 'EPERM') return send(res, 403, { error: 'permission denied' })
    if (err?.code === 'ENOSPC' || err?.code === 'EDQUOT') return send(res, 507, { error: 'the workspace volume is full' })
    throw err
  }
  return send(res, 405, { error: 'method not allowed' })
}

// ---- Skill fetch (#885) --------------------------------------------------------------
// POST /v1/skills/fetch {slug, url, subdir, marker}: download an external
// skill's pinned tarball and extract its subdir into ~/.claude/skills/<slug>/.
// The download happens in-VM by design (licensing: the content flows
// upstream → user VM, never through the platform). The control plane decides
// WHETHER to fetch (managed-marker + pin cache check) — this endpoint only
// does the mechanics, atomically: extract to a sibling temp dir, stamp the
// managed marker, then swap into place.

const MAX_SKILL_TARBALL_BYTES = 32 * 1024 * 1024
const SKILL_SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/
const execFileP = promisify(execFile)

// Per-slug serialization: session-start seeding can race a dashboard-toggle
// live sync for the same slug; rename(2) can't replace a non-empty dir, so
// the loser would 500 spuriously. The chained job also lets the loser
// cache-hit on the winner's marker instead of re-downloading.
const skillFetchLocks = new Map()

async function handleSkillFetch(req, res) {
  const body = await readBody(req)
  for (const f of ['slug', 'url', 'subdir', 'marker']) {
    if (typeof body[f] !== 'string' || body[f] === '') throw badRequest(`missing ${f}`)
  }
  if (!SKILL_SLUG_RE.test(body.slug)) throw badRequest('invalid slug')
  let srcURL
  try {
    srcURL = new URL(body.url)
  } catch {
    throw badRequest('invalid url')
  }
  if (srcURL.protocol !== 'https:') throw badRequest('url must be https')
  const subdir = body.subdir.replace(/^\/+|\/+$/g, '')
  if (subdir === '' || subdir.split('/').some((p) => p === '' || p === '.' || p === '..')) {
    throw badRequest('invalid subdir')
  }

  const prev = skillFetchLocks.get(body.slug) || Promise.resolve()
  const job = prev.catch(() => {}).then(() => fetchSkillContent(body, subdir))
  skillFetchLocks.set(body.slug, job)
  try {
    return send(res, 200, await job)
  } finally {
    if (skillFetchLocks.get(body.slug) === job) skillFetchLocks.delete(body.slug)
  }
}

async function fetchSkillContent(body, subdir) {
  const destAbs = await resolveJailed(`.claude/skills/${body.slug}`)
  const skillsDir = dirname(destAbs)

  // A daemon/VM death mid-fetch can leak marker-less temp dirs that the
  // managed-dir reconciliation refuses to touch — and a leaked extract dir
  // carries a SKILL.md the SDK would discover as a phantom skill. Sweep our
  // own leftovers before every fetch.
  try {
    for (const name of await readdir(skillsDir)) {
      if (name.startsWith(`${body.slug}.zwrm-fetch-`)) {
        await rm(pathResolve(skillsDir, name), { recursive: true, force: true }).catch(() => {})
      }
    }
  } catch {
    // skills dir doesn't exist yet — nothing to sweep
  }

  // A racing fetch may have completed while we queued: same marker = same
  // pin, nothing to do.
  try {
    const existing = await readFile(pathResolve(destAbs, '.zwrm-managed'), 'utf8')
    if (existing === body.marker) return { fetched: false, cached: true }
  } catch {
    // absent or unreadable — proceed with the fetch
  }

  const tmpBase = `${destAbs}.zwrm-fetch-${randomUUID().slice(0, 8)}`
  const tarPath = `${tmpBase}.tgz`
  const extractDir = `${tmpBase}.d`
  try {
    const resp = await fetch(body.url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) })
    if (!resp.ok || !resp.body) throw badRequest(`upstream fetch failed: HTTP ${resp.status}`)
    await mkdir(skillsDir, { recursive: true })
    let size = 0
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length
        if (size > MAX_SKILL_TARBALL_BYTES) return cb(badRequest('tarball too large (max 32MB)'))
        cb(null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(resp.body), counter, createWriteStream(tarPath, { flags: 'wx' }))

    // Extract only the skill's subdir. The tarball root is "<repo>-<sha>/",
    // so strip that component plus the subdir's own.
    // --no-wildcards-match-slash: without it '*' crosses '/' and the pattern
    // also matches DEEPER occurrences (e.g. examples/vendor/<subdir>/...),
    // polluting the skill dir with mis-stripped foreign files.
    await mkdir(extractDir, { recursive: true })
    const strip = 1 + subdir.split('/').length
    try {
      await execFileP('tar', ['-xzf', tarPath, '-C', extractDir,
        `--strip-components=${strip}`, '--wildcards', '--no-wildcards-match-slash',
        `*/${subdir}/*`], { timeout: 30_000 })
    } catch (err) {
      // tar exits 2 with "Not found in archive" when the subdir vanished at
      // this pin — an actionable 400, not an opaque 500.
      if (`${err?.stderr || ''}`.includes('Not found in archive')) {
        throw badRequest('tarball does not contain the skill subdir (upstream path moved?)')
      }
      throw err
    }
    // Sanity: a skill dir must carry SKILL.md — catches a moved/renamed
    // upstream path before it replaces a working copy.
    try {
      await lstat(pathResolve(extractDir, 'SKILL.md'))
    } catch {
      throw badRequest('fetched skill has no SKILL.md (upstream path moved?)')
    }

    // Marker BEFORE the swap so the dir is born managed.
    await writeFile(pathResolve(extractDir, '.zwrm-managed'), body.marker)
    await rm(destAbs, { recursive: true, force: true })
    await rename(extractDir, destAbs)
    return { fetched: true, bytes: size }
  } finally {
    await rm(tarPath, { force: true }).catch(() => {})
    await rm(extractDir, { recursive: true, force: true }).catch(() => {})
  }
}

// In-guest memory reclaim (#851): drop the page cache and compact so
// virtio-balloon free page reporting can hand idle memory back to the host
// (FPR only sees FREE pages; cache pins host RSS until dropped). Runs the
// fixed root helper via sudo (the agent user has passwordless sudo). VM-wide
// and session-agnostic — it never touches session state — so it lives beside
// /healthz, not under /v1/sessions. Reports MemFree before/after: that is
// the FPR-visible quantity (MemAvailable barely moves on a cache drop).
function readMemFreeMB() {
  try {
    const m = readFileSync('/proc/meminfo', 'utf8').match(/^MemFree:\s+(\d+) kB/m)
    return m ? Math.round(Number(m[1]) / 1024) : 0
  } catch {
    return 0
  }
}

async function handleReclaim(res) {
  const before = readMemFreeMB()
  await new Promise((resolve, reject) => {
    execFile('sudo', ['/usr/local/sbin/zwrm-reclaim'], { timeout: 10_000 }, (err, _stdout, stderr) => {
      if (err) reject(Object.assign(new Error(`reclaim failed: ${stderr || err.message}`), { status: 500 }))
      else resolve()
    })
  })
  const after = readMemFreeMB()
  log(`reclaim: MemFree ${before} MB -> ${after} MB`)
  send(res, 200, {
    mem_free_mb_before: before,
    mem_free_mb_after: after,
    freed_mb: Math.max(0, after - before),
  })
}

// ---- Routes -----------------------------------------------------------------------

// handleComputer answers a request that is about the computer; false says it
// is not one. Who may ask is checked before.
export async function handleComputer(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean)
  // Image-declared desktop (#1680): status, start, and who holds input. The
  // VNC stream itself is the Upgrade handler below. Read per request (one
  // small file) like the MCP manifests; tests point ZWRM_DESKTOP_MANIFEST
  // elsewhere.
  if (url.pathname === '/desktop' || url.pathname.startsWith('/desktop/')) {
    const desktop = await loadDesktop(process.env.ZWRM_DESKTOP_MANIFEST || undefined, log)
    if (req.method === 'GET' && url.pathname === '/desktop') {
      return send(res, 200, await desktopStatus(desktop))
    }
    if (!desktop) return send(res, 409, { error: 'this workspace image has no desktop' })
    if (req.method === 'POST' && url.pathname === '/desktop/start') {
      try {
        await startDesktop(desktop, log)
      } catch (err) {
        return send(res, 502, { error: err?.message || String(err) })
      }
      return send(res, 200, { running: true })
    }
    if (req.method === 'PUT' && url.pathname === '/desktop/control') {
      const body = await readBody(req)
      const c = await writeControl(desktop, { holder: body?.holder, userId: body?.user_id, renew: body?.renew === true })
      return send(res, 200, { control: c.holder, ...(c.userId ? { control_user_id: c.userId } : {}) })
    }
  }

  if (req.method === 'POST' && url.pathname === '/browser-login') {
    const sockets = await loadBrowserLogin(process.env.ZWRM_BROWSER_LOGIN_MANIFEST || undefined, log)
    if (!sockets) return send(res, 409, { error: 'this workspace image has no browser to sign in on' })
    return send(res, 200, await browserLogin(sockets, await readBody(req)))
  }

  if (req.method === 'POST' && url.pathname === '/reclaim') {
    return await handleReclaim(res)
  }

  if (parts[0] === 'v1' && parts[1] === 'files' && parts.length === 2) {
    return await handleFiles(req, res, url)
  }
  if (req.method === 'POST' && parts[0] === 'v1' && parts[1] === 'skills' && parts[2] === 'fetch' && parts.length === 3) {
    return await handleSkillFetch(req, res)
  }
  return false
}

// The live-view stream (#1680): the control plane asks for
// `GET /desktop/vnc` with `Upgrade: zwrm-vnc` and the daemon token, and the
// socket becomes a raw relay to the image's loopback VNC server. Node hands
// every Upgrade request here instead of to the request handler above, so the
// token gate is repeated; anything else on this path is refused.
// authorized(req) is the daemon token's check.
export async function handleUpgrade(req, socket, head, authorized) {
  const refuse = (status, text, body) => socket.end(
    `HTTP/1.1 ${status} ${text}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify(body)}`)
  socket.on('error', () => socket.destroy())
  try {
    const url = new URL(req.url, 'http://localhost')
    if (!authorized(req)) {
      return refuse(401, 'Unauthorized', { error: 'unauthorized' })
    }
    if (req.method !== 'GET' || url.pathname !== '/desktop/vnc' ||
        String(req.headers.upgrade || '').toLowerCase() !== 'zwrm-vnc') {
      return refuse(404, 'Not Found', { error: 'not found' })
    }
    const desktop = await loadDesktop(process.env.ZWRM_DESKTOP_MANIFEST || undefined, log)
    if (!desktop) return refuse(409, 'Conflict', { error: 'this workspace image has no desktop' })
    relayVNC(desktop, socket, head, log)
  } catch (err) {
    log(`desktop: upgrade failed: ${err?.message || err}`)
    socket.destroy()
  }
}
