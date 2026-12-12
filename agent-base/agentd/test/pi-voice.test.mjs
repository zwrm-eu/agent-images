import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SpokenText, spokenAssistant, spokenContext, spokenToolDenial } from '../drivers/pi-voice.mjs'

test('spoken policy blocks native, discovered and unknown tools before permission mode', () => {
  const hidden = ['bash', 'read', 'write', 'edit', 'tool_search', 'wait_for_task', 'mcp__device__screenshot', 'mcp__office__send', 'mcp__zwrm__delegate', 'mcp__zwrm__search_knowledge_extra', 'new_tool']
  const knowledge = 'mcp__zwrm__search_knowledge'
  for (const name of hidden) assert.equal(spokenToolDenial(name).block, true)
  assert.equal(spokenToolDenial(knowledge), undefined)
  const messages = [{ role: 'system', toolsAdded: [...hidden, knowledge].map((name) => ({ name })) }]
  assert.deepEqual(spokenContext(messages).messages[0].toolsAdded, [{ name: knowledge }])
  assert.equal(messages[0].toolsAdded.length, hidden.length + 1)
})

test('the proposal is private even across arbitrary stream boundaries', () => {
  const reply = 'A < B. <voice>{"brief":"Create report"}</voice>'
  for (let i = 0; i <= reply.length; i++) {
    const filter = new SpokenText()
    assert.equal(filter.push(reply.slice(0, i)) + filter.push(reply.slice(i)), 'A < B. ')
  }
  const filter = new SpokenText()
  assert.equal([...reply].map((c) => filter.push(c)).join(''), 'A < B. ')
})

test('a repeated, malformed, interrupted or nonfinal marker never proposes work', () => {
  function parse(suffix, reason = 'stop') {
    const payload = { message: { content: [{ type: 'text', text: 'Hello <vo' }, { type: 'text', text: 'ice>' + suffix }], stop_reason: reason } }
    spokenAssistant(payload)
    assert.equal(payload.message.content.map((c) => c.text).join(''), 'Hello')
    return payload
  }
  const draft = '{"brief":"Make a report"}</voice>'
  assert.equal(parse(draft).voice_brief, 'Make a report')
  assert.equal(parse('{"cancel":true}</voice>').voice_cancel, true)
  for (const payload of [parse(draft, 'aborted'), parse(draft, 'toolUse'), parse(draft + '<voice>' + draft), parse('{"cancel":true,"brief":"A"}</voice>'), parse('{"brief":"A"')]) {
    assert.equal(payload.voice_brief, undefined)
    assert.equal(payload.voice_cancel, undefined)
  }
})
