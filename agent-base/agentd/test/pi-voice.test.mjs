import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SpokenText, prepareSpokenTool, spokenAssistant, spokenContext, spokenPrompt, spokenToolsFor } from '../drivers/pi-voice.mjs'

const delegate = 'mcp__zwrm__delegate'
const status = 'mcp__zwrm__task_status'
const searches = ['mcp__zwrm__search_knowledge', 'mcp__zwrm__web_search', 'mcp__zwrm__web_fetch', 'mcp__zwrm__list_agents']

test('spoken policy blocks native, unconfigured and unknown tools before permission mode', () => {
  const hidden = [
    'bash', 'read', 'write', 'edit', 'tool_search', 'wait_for_task', 'mcp__device__screenshot', 'mcp__office__send',
    'mcp__zwrm__delegate_task', 'mcp__zwrm__task_cancel', 'mcp__zwrm__answer_task_question', 'mcp__zwrm__research',
    'mcp__zwrm__search_knowledge_extra', 'mcp__other__web_search', 'new_tool',
  ]
  for (const name of hidden) assert.equal(prepareSpokenTool(name, {}).block, true)
  for (const name of searches) assert.equal(prepareSpokenTool(name, {}), undefined)
  const tools = [...hidden, ...searches].map((name) => ({ name }))
  const messages = [{ role: 'system', toolsAdded: tools, toolsRemoved: tools }]
  const [voice] = spokenContext(messages).messages
  for (const list of [voice.toolsAdded, voice.toolsRemoved]) assert.deepEqual(list.map((t) => t.name), searches)
  assert.equal(messages[0].toolsAdded.length, hidden.length + searches.length)
})

test('voice admits exactly the connector tools listed in this session, including on resume', () => {
  const mail = 'mcp__google-workspace__search_threads'
  const local = 'mcp__browser__open'
  const device = 'mcp__device__screenshot'
  const removed = 'mcp__google-workspace__trash_thread'
  const bridge = [mail, local, device].map((name) => ({ name }))
  const allowed = spokenToolsFor(bridge, new Set(['google-workspace']))
  const restored = [{ role: 'system', toolsAdded: [...bridge, { name: removed }] }]
  assert.deepEqual(spokenContext(restored, allowed).messages[0].toolsAdded, [{ name: mail }])
  assert.equal(prepareSpokenTool(mail, {}, 'message', allowed), undefined)
  for (const name of [removed, local, device, 'tool_search', 'bash']) {
    assert.equal(prepareSpokenTool(name, {}, 'message', allowed).block, true)
  }
  assert.equal(prepareSpokenTool(mail, {}, 'message', spokenToolsFor(bridge, new Set())).block, true)
})

test('spoken task declarations expose only live parameters and preserve the original schemas', () => {
  const agent = { type: 'string', description: 'Name' }
  const brief = { type: 'string' }
  const toolsAdded = [
    { name: delegate, description: 'Attach files', parameters: { properties: { agent, brief, key: {}, files: {}, follows: {} } } },
    { name: status, description: 'Copy files', parameters: { properties: { id: {} } } },
  ]
  const original = structuredClone(toolsAdded)
  const [ask, list] = spokenContext([{ role: 'system', toolsAdded }]).messages[0].toolsAdded
  assert.deepEqual(ask.parameters.properties, { agent, brief })
  assert.deepEqual(ask.parameters.required, ['agent', 'brief'])
  assert.deepEqual(list.parameters.properties, {})
  for (const tool of [ask, list]) {
    assert.equal(tool.parameters.additionalProperties, false)
    assert.doesNotMatch(tool.description, /files/)
  }
  assert.deepEqual(toolsAdded, original)
})

test('live handoffs defer to chat permissions and pin the same key across retries and edits', () => {
  const task = { agent: 'editor', brief: 'Check the title' }
  for (const input of [{ ...task }, { ...task, key: 'other' }]) {
    assert.equal(prepareSpokenTool(delegate, input, 'first'), undefined)
    assert.deepEqual(input, { ...task, key: 'voice:first' })
    prepareSpokenTool(delegate, input, 'second')
    assert.equal(input.key, 'voice:second')
  }
  assert.equal(prepareSpokenTool(delegate, task).block, true)
  for (const patch of [
    { files: ['x'] }, { Files: [] }, { follows: 'abc' }, { FOLLOWS: 'abc' }, { other: true },
    { brief: ' ' }, { agent: '' }, { brief: {} }, { agent: 123 },
  ]) assert.equal(prepareSpokenTool(delegate, { ...task, ...patch }, 'first').block, true)
  assert.equal(prepareSpokenTool(status, {}), undefined)
  for (const input of [null, [], { id: '123' }, { ID: '123' }, { extra: '' }]) {
    assert.equal(prepareSpokenTool(status, input).block, true)
  }
})

test('the spoken prompt describes available tools and restores the ordinary tool list', () => {
  const selectedTools = ['bash', 'mcp__zwrm__web_search', delegate]
  const event = {
    systemPromptOptions: { selectedTools },
    get systemPrompt() { return this.systemPromptOptions.selectedTools.join(',') },
  }
  const { systemPrompt } = spokenPrompt(event)
  assert.match(systemPrompt, /^mcp__zwrm__web_search,mcp__zwrm__delegate/)
  assert.match(systemPrompt, /one handoff per utterance/)
  assert.doesNotMatch(systemPrompt, /task_status|list_agents/)
  assert.equal(event.systemPromptOptions.selectedTools, selectedTools)
  event.systemPromptOptions.selectedTools = ['bash']
  assert.doesNotMatch(spokenPrompt(event).systemPrompt, /web_search|public facts|handoff|task_status|list_agents/)
})

test('a delegation attempt suppresses after-call work for this utterance only', () => {
  const turn = {}
  spokenAssistant({ message: { content: [{ type: 'tool_use', name: delegate }], stop_reason: 'toolUse' } }, turn)
  const reply = () => ({ message: { content: [{ type: 'text', text: 'Hello <voice>{"brief":"Repeat"}</voice>' }], stop_reason: 'stop' } })
  const same = reply()
  spokenAssistant(same, turn)
  assert.equal(same.message.content[0].text, 'Hello')
  assert.equal(same.voice_brief, undefined)
  const next = reply()
  spokenAssistant(next, {})
  assert.equal(next.voice_brief, 'Repeat')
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
