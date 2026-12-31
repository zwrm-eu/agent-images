// What a spoken message adds to its turn (drivers/pi-voice.mjs).

import test from 'node:test'
import assert from 'node:assert/strict'
import { CALL_NOTE, SPOKEN_MODEL, SPOKEN_NOTE, cutOffNote, spokenModel, spokenNote, withNote } from '../drivers/pi-voice.mjs'

// The whole of it, word by word: a change here is a change to how every call sounds.
const NOTE = `[Platform: during a call]
This message was spoken in a call, and your answer is read out to the person as you write it. Write in the language they speak, in a few short, natural sentences, with nothing that can't be read out: no lists, tables, links or markup. What is long or has to be exact, such as a table, a document or an address, goes into the chat as a file or into work you hand on; say in a sentence that it is there.
Speech recognition can mishear a name, a number or a date. When they ask for something that changes anything, say in a few words what you understood as you take it on, and ask first where it is unclear.
[Platform: end]

`

test('the note stands before the spoken words, in the request alone', () => {
  const messages = [
    { role: 'user', content: 'Typed before' },
    { role: 'assistant', content: [{ type: 'text', text: 'Yes.' }] },
    { role: 'user', content: [{ type: 'text', text: 'Are you there?' }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'found' }] },
  ]
  const before = structuredClone(messages)
  const request = withNote(messages, SPOKEN_NOTE)
  assert.deepEqual(messages, before, 'the conversation itself is as it was')
  assert.deepEqual(request[2].content, [{ type: 'text', text: NOTE }, { type: 'text', text: 'Are you there?' }])
  assert.deepEqual([request[0], request[1], request[3]], [before[0], before[1], before[3]])
  assert.equal(withNote([{ role: 'user', content: 'Hello' }], SPOKEN_NOTE)[0].content, NOTE + 'Hello')
  assert.deepEqual(withNote([], SPOKEN_NOTE), [])
})

test('what else comes in during a call has the same note, but for how it came', () => {
  assert.equal(CALL_NOTE, `The person is in a call with you right now, and what you write to them is read out. Write in the language they speak, in a few short, natural sentences, with nothing that can't be read out: no lists, tables, links or markup. What is long or has to be exact, such as a table, a document or an address, goes into the chat as a file or into work you hand on; say in a sentence that it is there.`)
})

test('the spoken model never thinks and leaves the catalog as it is', () => {
  const model = { id: SPOKEN_MODEL, baseUrl: 'https://catalog', thinkingLevelMap: { high: 'high' } }
  const spoken = spokenModel(model, 'https://gateway')
  assert.equal(spoken.baseUrl, 'https://gateway')
  assert.deepEqual([...new Set(Object.values(spoken.thinkingLevelMap))], ['none'])
  assert.deepEqual(model, { id: SPOKEN_MODEL, baseUrl: 'https://catalog', thinkingLevelMap: { high: 'high' } })
  assert.equal(spokenModel(model).baseUrl, 'https://catalog')
})

test('an answer they spoke over is told with how far they heard it', () => {
  assert.equal(spokenNote(null), SPOKEN_NOTE)
  assert.equal(spokenNote({ heard: 'It is out.' }), SPOKEN_NOTE + '\n' + cutOffNote('It is out.'))
  assert.match(cutOffNote('It is out.'), /^They spoke over your answer to what they said before\. Of that answer they heard this much: "It is out\." They did not hear the rest\. Go by what they say now/)
  assert.match(cutOffNote(''), /^They spoke over your answer to what they said before as it began: they heard no whole sentence of it\. Go by what they say now/)
})
