// Cross-deploy contract: dashboard/src/lib/agentChatModel.ts strips this exact
// frozen tag from durable user messages. Change both ends only in one rollout.
export const ATTACHED_CONTEXT_MARKER = '<zwrm-attached-context>'
export const ATTACHED_CONTEXT_END = ATTACHED_CONTEXT_MARKER.replace('<', '</')

// The control plane's limits are authoritative. These daemon-side defense-in-
// depth caps must stay greater than or equal to the corresponding CP caps.
// Daemons before #1666 allowed 8 files of 2 MiB each; the control plane sends
// more than that only to a daemon that advertises the 'bulk-attachments' cap.
// Any file the workspace upload API accepts (MAX_FILE_BYTES) can be attached.
export const MAX_ATTACHMENTS = 100
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024

function cleanAttachment(value) {
  if (!value || typeof value !== 'object') return null
  const path = typeof value.path === 'string' ? value.path.trim() : ''
  const size = Number(value.size)
  if (!path || path.startsWith('/') || path.split('/').includes('..')) return null
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ATTACHMENT_BYTES) return null
  return {
    id: typeof value.id === 'string' ? value.id.slice(0, 128) : '',
    path,
    name: typeof value.name === 'string' && value.name ? value.name : path.split('/').at(-1),
    mime_type: typeof value.mime_type === 'string' ? value.mime_type : 'text/plain; charset=utf-8',
    size,
    source: value.source === 'upload' ? 'upload' : 'workspace',
  }
}

// The control plane has already read and validated these references against
// this session's workspace. Agentd keeps a second, cheap shape/path check so
// a direct daemon caller cannot smuggle arbitrary paths into the prompt.
const MAX_AUTHOR_FIELD = 256

// cleanAuthor bounds the member identity the control plane attributes a
// message or decision to ({id, name?, email?, image?}, #1784). Null when
// there is none or it is malformed, so a direct daemon caller cannot smuggle
// arbitrary shapes into the durable timeline.
export function cleanAuthor(value) {
  if (!value || typeof value !== 'object') return null
  const field = (name) => (typeof value[name] === 'string' ? value[name].trim().slice(0, MAX_AUTHOR_FIELD) : '')
  const id = field('id')
  if (!id) return null
  const author = { id }
  for (const name of ['name', 'email', 'image']) {
    const cleaned = field(name)
    if (cleaned) author[name] = cleaned
  }
  return author
}

// speakerLine leads a shared chat's prompt with who is talking, in the
// "[From: Name <email>]" form the control plane's SharedChatPrompt tells the
// model to expect. Never part of the visible message text.
export function speakerLine(author) {
  if (!author) return ''
  // Line breaks, invisible characters and brackets can't break out of the
  // header or start another one.
  const name = (author.name || author.email || author.id).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]［］]/gu, ' ')
  const email = author.email && author.email !== name
    ? ` <${author.email.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>\[\]［］]/gu, ' ')}>`
    : ''
  return `[From: ${name}${email}]`
}

// escapeSpeakerLines keeps a shared chat's message text from posing as the
// platform: every "[From:" in it is escaped, wherever it stands (a quote,
// bold, after an invisible character) and however it is spaced or bracketed,
// so the only header the model reads as a speaker is the one speakerLine
// adds.
export function escapeSpeakerLines(text) {
  return text.replace(/([\[［])([\s\p{Cf}]*from[\s\p{Cf}]*[:：])/giu, '\\$1$2')
}

// platformLine leads a message the control plane itself sends (#1910), such
// as the results of tasks the agent asked other agents for, in the
// "[Platform: kind]" form the control plane's prompt tells the model about.
export function platformLine(kind) {
  const clean = String(kind || 'message').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]［］]/gu, ' ').trim().slice(0, 64)
  return `[Platform: ${clean || 'message'}]`
}

// escapePlatformLines keeps every other message, in any chat, from posing
// as the platform: each "[Platform:" in it is escaped, as escapeSpeakerLines
// escapes "[From:".
export function escapePlatformLines(text) {
  return text.replace(/([\[［])([\s\p{Cf}]*(?:platform|current\s+time)[\s\p{Cf}]*[:：])/giu, '\\$1$2')
}

// Only the control plane supplies the clock. Like the speaker header, it
// belongs in the model's prompt, never in the member's visible message.
function timeLine(value) {
  if (typeof value !== 'string' || value.length > 140 ||
    !/^[A-Za-z]+, \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC[+-]\d{2}:\d{2} \((?:[A-Za-z0-9_+/-]+|user time zone unknown)\)$/.test(value)) return ''
  return `[Current time: ${value}]\n`
}

// MAX_MESSAGE_ID bounds a control plane message id; RECENT_MESSAGE_IDS is
// how many a session remembers to drop a resent message once (#1910).
export const MAX_MESSAGE_ID = 128
export const RECENT_MESSAGE_IDS = 256

// cleanMessageId is the id the control plane gave a message, "" for none.
export function cleanMessageId(value) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_MESSAGE_ID) : ''
}

// clientKey is what a session remembers a client's own id of a message by, '' for none:
// two people may give the same one. No message_id has a space in it.
export function clientKey(clientId, author) {
  return clientId ? `client ${author?.id || ''} ${clientId}` : ''
}

// inputTaken is the payload of input.taken: the agent has taken up the message (#2912).
// Its message.context says only that the session has it.
export function inputTaken(id, clientId) {
  return { input_id: id, ...(clientId ? { client_message_id: clientId } : {}) }
}

// RecentIds remembers the last ids it was given, oldest forgotten first.
export class RecentIds {
  constructor(limit = RECENT_MESSAGE_IDS) {
    this.limit = limit
    this.ids = new Set()
  }

  has(id) {
    return !!id && this.ids.has(id)
  }

  add(id) {
    if (!id) return
    this.ids.delete(id)
    this.ids.add(id)
    while (this.ids.size > this.limit) this.ids.delete(this.ids.values().next().value)
  }

  // delete forgets a message that was held and then dropped (#2004), so the
  // control plane sending it again is not answered as a duplicate.
  delete(id) {
    if (id) this.ids.delete(id)
  }
}

// startBlock is what the platform tells the agent at the start of a conversation
// (#2785), between two lines only the platform writes: goals and titles in it are
// people's and the agent's own words, so nothing in them may pose as either.
// Bounded well past the control plane's own limit. The control plane's model
// routing leaves it out by these two lines (withoutStart in llmgateway).
const MAX_START = 8000
function startBlock(value) {
  const text = typeof value === 'string' ? value.trim().slice(0, MAX_START) : ''
  return text ? platformBlock('start of the conversation', text) : ''
}

export function platformBlock(kind, text) {
  return `${platformLine(kind)}\n${escapePlatformLines(escapeSpeakerLines(text))}\n${platformLine('end')}\n\n`
}

// aboutBlock is what the platform says about this one message (#2786): that it was
// written in Teams, and what that means for the answer. Between the same two kinds
// of lines, for the harness alone. Never cut, since half a name in it could not be
// hidden from a model provider: too much of it refuses the message.
const MAX_ABOUT = 32_000
function aboutBlock(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return ''
  if (text.length > MAX_ABOUT) throw new Error('too much about a message')
  return platformBlock('about this message', text)
}

// cleanVia is where a message was written when that was not in a chat client, ''
// for anything that is no such name.
export function cleanVia(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value) ? value : ''
}

// options.attributed marks a shared chat's message (#1784): options.speaker
// (a cleaned author, null for a message no member sent) leads the prompt
// with speakerLine, and the text's own "[From:" lines are escaped.
// options.platform (a kind, #1910) marks a message the control plane sends
// itself: platformLine leads it and nothing in it is escaped. Every other
// message has its "[Platform:" lines escaped. options.start is what comes
// before the text for the harness alone (startBlock); `started` says it is there.
// options.about is what it is told about this message (aboutBlock), a platform one too.
export function prepareMessage(text, requestedAttachments, options = {}) {
  if (typeof text !== 'string') throw new Error('missing text')
  if (requestedAttachments != null && !Array.isArray(requestedAttachments)) throw new Error('attachments must be an array')
  if ((requestedAttachments?.length ?? 0) > MAX_ATTACHMENTS) throw new Error('too many attachments')
  const attachments = (requestedAttachments || []).map(cleanAttachment)
  if (attachments.some((attachment) => !attachment)) throw new Error('invalid attachment')
  if (text.trim() === '' && attachments.length === 0) throw new Error('missing text')

  const visibleText = text.trim()
  const platform = typeof options.platform === 'string' && options.platform !== ''
  const attributed = !platform && (options.attributed === true || !!options.speaker)
  const speaker = platform ? platformLine(options.platform) : speakerLine(options.speaker)
  const start = startBlock(platform ? '' : options.start)
  const lead = (speaker ? `${speaker}\n` : '') + timeLine(options.turnTime) + start + aboutBlock(options.about)
  const started = start ? { started: true } : {}
  let body = visibleText
  if (!platform) body = escapePlatformLines(attributed ? escapeSpeakerLines(visibleText) : visibleText)
  if (attachments.length === 0) return { prompt: `${lead}${body}`, text: visibleText, attachments, ...started }
  const references = attachments.map((attachment) =>
    `- ${JSON.stringify(attachment.path)} (${attachment.mime_type}, ${attachment.size} bytes)`).join('\n')
  return {
    prompt: `${lead}${body}${body ? '\n\n' : ''}${ATTACHED_CONTEXT_MARKER}\n` +
      (options.stored
        ? 'The user attached these files to the chat. Read them with read_file before relying on their contents:\n'
        : 'The user attached these validated files from the current workspace. Read them with your file tools before relying on their contents:\n') +
      `${references}\n${ATTACHED_CONTEXT_END}`,
    text: visibleText,
    attachments,
    ...started,
  }
}
