// A home of the test's own, imported before anything that reads $HOME as it is
// loaded: the daemon's file routes write and delete there.

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const dir = mkdtempSync(join(tmpdir(), 'zfront-'))
export const home = join(dir, 'home')
process.env.HOME = home
