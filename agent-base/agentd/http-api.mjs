// What the daemon's front (front.mjs), a session's process (server.mjs) and the
// routes about the whole computer (computer.mjs) all read requests with.

export const MAX_BODY_BYTES = 1024 * 1024

export function badRequest(msg) {
  const e = new Error(msg)
  e.status = 400
  return e
}

export async function readRaw(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw badRequest('body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function parseBody(raw) {
  if (raw.length === 0) return {}
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw badRequest('invalid JSON body')
  }
}

export const readBody = async (req) => parseBody(await readRaw(req))
