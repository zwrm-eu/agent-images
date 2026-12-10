// A graceful End: the turn running when it arrives finishes, then the harness
// winds down and the driver reports session.ended, which is what the control
// plane finalizes the session on. The claude CLI doesn't exit while it has
// background work, even with its input closed: a background shell may run for
// up to 24 hours (BASH_MAX_TIMEOUT_MS). Until it exits, the session refuses
// every message with a 409 and its chat can't start another. So once the
// session has been idle for END_IDLE_GRACE_MS after the End, the daemon stops
// the harness and ends the session itself. The pure part lives here; server.mjs
// owns the timer and the stop.

// How long an ending session waits, idle, for its harness to stop on its own.
// A CLI with nothing left to do exits well within it. Kept short because a
// client that ended a chat waits for the end before starting the next session
// (Cowork, 15 s), and the stop after it takes a few seconds more.
export const END_IDLE_GRACE_MS = 5000

// How often an ending session checks whether its grace is over.
export const END_POLL_MS = 500

// Once the grace is over, how long the harness gets to retire before it is
// aborted (it already had the grace to stop on its own).
export const END_STOP_GRACE_MS = 1000

// endOverdue reports whether an ending session's harness should be stopped:
// its turn is over, nothing holds the session, and it has been idle for the
// grace, counted from the End or its last idle, whichever came later.
export function endOverdue(s, now = Date.now()) {
  if (!s.ending || s.state !== 'idle' || s.controlBusy || s.swapping) return false
  return now - Math.max(s.endingSince || 0, s.idleSince || 0) >= END_IDLE_GRACE_MS
}
