// How many sessions of a harness may run on one computer at once, whatever its
// spec allows (max_sessions), and why where that is one. A new harness is
// listed here too: test/front.test.mjs holds this to the registry.
export const HARNESS_LIMITS = {
  claude: { max: Infinity },
  pi: { max: Infinity },
  codex: {
    max: 1,
    // $CODEX_HOME is one for the computer. The ChatGPT sign-in in it
    // (auth.json) holds a refresh token that works once, renewed by codex itself
    // and carried to the control plane by CodexLoginSync, which takes itself for
    // the only writer; .zwrm-thread-tools.json is read and rewritten whole
    // without a lock.
    why: 'codex sessions share one sign-in on a computer, so only one can run at a time',
  },
  opencode: {
    max: 1,
    // Frozen: nobody has looked at what two of its servers share.
    why: 'only one opencode session can run on a computer at a time',
  },
}
