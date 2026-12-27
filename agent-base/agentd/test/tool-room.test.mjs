// The room loaded connector tools share (#2026, drivers/tool-room.mjs). That it
// holds for what pi really sends is tested in session-host.test.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { declaredSize, loadedToolNames, ToolRoom } from '../drivers/tool-room.mjs'

const tool = (name, chars) => {
  const t = { name, description: '', parameters: {} }
  t.description = 'x'.repeat(chars - declaredSize(t))
  return t
}
const room = (budget, sizes) => new ToolRoom().hold(Object.entries(sizes).map(([n, c]) => tool(n, c)), budget)

let id = 0
const entry = (message) => ({ type: 'message', id: `e${++id}`, message })
const searched = (loaded, unloaded, isError = false) => entry({ role: 'toolResult', toolName: 'tool_search', isError, details: { loaded, ...(unloaded ? { unloaded } : {}) } })
const called = (toolName, isError = false) => entry({ role: 'toolResult', toolName, isError })

test('a new tool takes the place of the one used longest ago', () => {
  const r = room(300, { a: 100, b: 100, c: 100, d: 100, e: 100 })
  assert.deepEqual(r.load(['a', 'b', 'c']).unloaded, [])
  r.used('c')
  r.used('a')
  // b was a better match than c, but c and a were used since.
  assert.deepEqual(r.load(['d']).unloaded, ['b'])
  assert.deepEqual(r.load(['e']).unloaded, ['c'])
  assert.deepEqual(r.loaded, ['a', 'd', 'e'])
})

test('the best match always loads, and what is too large for the rest stays out', () => {
  const r = room(300, { small: 50, huge: 900, large: 280, other: 60 })
  r.load(['small'])
  assert.deepEqual(r.load(['huge']).unloaded, ['small'])
  assert.deepEqual(r.loaded, ['huge'])
  assert.deepEqual(r.load(['small', 'large', 'other']).unloaded.sort(), ['huge', 'large'])
  assert.deepEqual(r.loaded, ['other', 'small'])
})

test('only deferred tools are the room\'s', () => {
  const r = room(300, { a: 100, b: 100 })
  r.load(['a', 'bash'])
  r.used('bash')
  assert.deepEqual(r.loaded, ['a'])
  assert.deepEqual(r.active(['bash', 'b', 'mcp__zwrm__x']), ['bash', 'mcp__zwrm__x', 'tool_search', 'a'])
})

test('a branch gives back what tool_search loaded, in the order of its last use', () => {
  const entries = [
    // A chat from before deferral declared every tool directly: not counted.
    entry({ role: 'system', toolsAdded: [{ name: 'all_of_them' }] }),
    called('all_of_them'),
    searched(['a', 'b', 'c']),
    entry({ role: 'toolResult', toolName: 'a', details: { loaded: ['ignored'] } }),
    searched(['failed'], undefined, true),
    called('b'),
    searched(['d'], ['c']),
  ]
  assert.deepEqual(loadedToolNames(entries), ['a', 'b', 'd'])
  assert.deepEqual(loadedToolNames(undefined), [])
})

test('a compaction leaves the tools its kept part uses', () => {
  const kept = called('b')
  const entries = [searched(['a', 'b', 'c']), called('a'), kept, { type: 'compaction', id: 'x', firstKeptEntryId: kept.id }, searched(['d']), called('a', true)]
  // a is gone, and the model calling it all the same doesn't bring it back.
  assert.deepEqual(loadedToolNames(entries), ['b', 'd'])
  // One that kept nothing findable leaves only what came after it.
  entries[3].firstKeptEntryId = 'gone'
  assert.deepEqual(loadedToolNames(entries), ['d'])
})

test('a chat resumed with more tools than fit keeps the latest', () => {
  const r = room(200, { a: 100, b: 100, c: 100 })
  r.reset([searched(['a', 'b', 'c']), called('c')])
  assert.deepEqual(r.loaded, ['a', 'c'])
})

test('a search also finds the tools of a user\'s own extension', async () => {
  const r = room(300, { a: 100 })
  let active = ['bash']
  let registered
  const pi = {
    getActiveTools: () => active, getAllTools: () => [], setActiveTools: (next) => { active = next },
    registerTool: (t) => { registered = t }, on: () => {},
  }
  r.extension(() => (tools) => tools.registerTool({
    name: 'tool_search',
    execute: async () => {
      tools.setActiveTools([...tools.getActiveTools(), 'own', 'a'])
      return { content: [], details: { loaded: ['own', 'a'] } }
    },
  }))(pi)
  assert.deepEqual((await registered.execute()).details.loaded, ['own', 'a'])
  assert.deepEqual(active, ['bash', 'own', 'tool_search', 'a'])
})
