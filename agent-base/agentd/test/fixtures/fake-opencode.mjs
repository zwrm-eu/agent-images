#!/usr/bin/env node
// `opencode serve` as a program of its own that ignores SIGTERM. It leaves its
// pid in $FAKE_OPENCODE_PID.
import { writeFileSync } from 'node:fs'
import { startFakeOpenCode } from '../fake-opencode-server.mjs'

process.on('SIGTERM', () => {})
const fake = await startFakeOpenCode({ password: process.env.OPENCODE_SERVER_PASSWORD })
writeFileSync(process.env.FAKE_OPENCODE_PID, String(process.pid))
console.log(`opencode server listening on ${fake.url}`)
