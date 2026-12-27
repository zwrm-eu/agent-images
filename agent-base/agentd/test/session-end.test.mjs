// A graceful End is bounded once the turn is over (session-end.mjs): a claude
// CLI with a background shell kept an ended session refusing messages for
// over half an hour, and its chat could start no other session.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { END_IDLE_GRACE_MS, endOverdue } from '../session-end.mjs'
import { inOrder } from './source-order.mjs'

const NOW = 1_000_000

function ending(fields = {}) {
  return {
    ending: true,
    endingSince: NOW - END_IDLE_GRACE_MS,
    state: 'idle',
    idleSince: NOW - 2 * END_IDLE_GRACE_MS,
    controlBusy: null,
    swapping: false,
    ...fields,
  }
}

test('an ending session idle for the grace is overdue', () => {
  assert.equal(endOverdue(ending(), NOW), true)
})

test('only an ending session is ever overdue', () => {
  assert.equal(endOverdue(ending({ ending: false }), NOW), false)
})

test('the turn the End let finish is never cut', () => {
  for (const state of ['working', 'blocked', 'starting', 'ended', 'error']) {
    assert.equal(endOverdue(ending({ state }), NOW), false, state)
  }
})

test('nothing holding the session is cut either', () => {
  assert.equal(endOverdue(ending({ controlBusy: 'command' }), NOW), false, 'a command turn')
  assert.equal(endOverdue(ending({ swapping: true }), NOW), false, 'a set-up change mid-swap')
})

test('the grace counts from the End or the last idle, whichever came later', () => {
  // Idle for long before the End: the grace starts at the End.
  assert.equal(endOverdue(ending({ endingSince: NOW - END_IDLE_GRACE_MS + 1 }), NOW), false)
  // A turn of its own after the End (a background task's notification): the
  // grace starts again when it is over.
  assert.equal(endOverdue(ending({ idleSince: NOW - END_IDLE_GRACE_MS + 1 }), NOW), false)
  assert.equal(endOverdue(ending({ idleSince: NOW - END_IDLE_GRACE_MS }), NOW), true)
})

test('the bound ends well inside the wait of a client that ended the chat', () => {
  // Cowork waits 15 s for an ended session before it starts the next one.
  assert.ok(END_IDLE_GRACE_MS <= 5000)
})

test('every End arms the bound, and a stopped harness still ends the session', async () => {
  const src = await readFile(new URL('../server.mjs', import.meta.url), 'utf8')
  const end = src.slice(src.indexOf('\nfunction endSession('), src.indexOf('\nfunction armEndTimer('))
  inOrder(end, ['s.driver.beginEnd()', 'armEndTimer(s)'], 'endSession arms the timer after beginEnd')
  const force = src.slice(src.indexOf('\nasync function forceEnd('), src.indexOf('\n// ---- Live set-up change'))
  const retire = force.indexOf('await retireDriver(s, END_STOP_GRACE_MS')
  const synced = force.indexOf('await persist(s)')
  const ended = force.indexOf('endNeverStartedSession(s)')
  assert.ok(retire !== -1 && synced > retire && ended > synced, 'stop, sync, then session.ended')
  assert.ok(force.indexOf('process.exit(1)') > ended, 'a harness that would not stop takes the daemon only after the end is sent')
  assert.ok(force.indexOf('releasing = true') !== -1 && force.indexOf('releasing = true') < ended,
    'and no new session is taken between that end and the exit')
})
