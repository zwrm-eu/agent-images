// What a spoken message (#2884) adds to a turn that is otherwise the
// conversation's ordinary one: a fast model that doesn't think, since a second
// of silence is long in a call, and a note on how an answer that is read out is
// written. Both are for the model calls alone: the conversation keeps the message
// and its answer as if they had been typed. What else comes in during a call, such
// as the result of work or a message from Teams, is answered on the conversation's
// own model with the same note, since that answer is read out too.
import { platformBlock } from '../message-context.mjs'

export const SPOKEN_MODEL = 'anthropic/claude-haiku-5-5'

// How an answer that is read out is written. Every call sounds as this says: the tests hold
// it word for word, and llmgateway's callNote is the same text.
const READ_OUT = `Talk as a person does on the phone, in the language they speak: the answer first, in one to three short sentences, and more only where they ask for more. Don't praise the question, don't sum up at the end and don't offer further help. Nothing that can't be read out: no lists, tables, links, markup or emoji, and numbers, dates and times the way one says them. What is long or has to be exact, such as a table, a document or an address, goes into the chat as a file or into work you hand on; say in a sentence that it is there.`

export const SPOKEN_NOTE = `This message was spoken in a call, and your answer is read out to the person as you write it. ${READ_OUT}
If looking something up or doing something will take a moment, say in a few words of your own what you are doing before you start, so that they don't wait in silence. What you already know, answer at once.
Speech recognition can mishear a name, a number or a date, and it writes down a stray word or someone talking nearby as if it had been said to you. When they ask for something that changes anything, say in a few words what you understood as you take it on, and ask first where it is unclear, one thing at a time. Where you can't tell what they meant, ask one short question instead of guessing.`

// cutOffNote says how much of the answer before was heard when they spoke over it (the
// control plane works it out from what was played). pi leaves an answer that was stopped
// out of what the model is given, and one that was whole is there as if all of it had been
// said: neither tells the model what the person actually heard. It doesn't say that the
// answer was stopped: one that waits for a yes in the app goes on.
export function cutOffNote(heard) {
  const said = heard
    ? `They spoke over your answer to what they said before. Of that answer they heard this much: "${heard}" They did not hear the rest.`
    : 'They spoke over your answer to what they said before as it began: they heard no whole sentence of it.'
  // A noise or a voice nearby stops an answer like anything they say: then it goes on.
  const stray = heard ? 'go on from where they stopped hearing' : 'give that answer again'
  return `${said} Go by what they say now, and take up what they missed only where it still matters, without repeating what they heard. Where what they say now is plainly not meant for you, such as a stray word or someone talking nearby, don't ask about it: ${stray}.`
}

// spokenNote is what stands before a spoken message: the note, and what was cut off.
export function spokenNote(cutOff) {
  return cutOff ? `${SPOKEN_NOTE}\n${cutOffNote(cutOff.heard)}` : SPOKEN_NOTE
}

// llmgateway's callNote is this text, which a model routing leaves out of what was asked.
export const CALL_NOTE = `The person is in a call with you right now, and what you write to them is read out. ${READ_OUT}`

// spokenModel is model without thinking, also in a compaction. Thinking is
// mapped to none and not left out, which would leave it to the provider, and the
// session's own level stays, since changing it would be kept with the chat.
export function spokenModel(model, baseUrl) {
  return {
    ...model,
    ...(baseUrl ? { baseUrl } : {}),
    thinkingLevelMap: { off: 'none', minimal: 'none', low: 'none', medium: 'none', high: 'none', xhigh: 'none', max: 'none' },
  }
}

// withNote puts a note before the words of the message being answered, the newest
// that isn't the agent's, in a request's own copy of the conversation.
export function withNote(messages, text) {
  const at = messages.findLastIndex((m) => m.role === 'user')
  if (at < 0) return messages
  const note = platformBlock('during a call', text)
  const { content } = messages[at]
  return messages.with(at, {
    ...messages[at],
    content: typeof content === 'string' ? note + content : [{ type: 'text', text: note }, ...content],
  })
}
