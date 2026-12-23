// The daemon as its launcher starts it, but for the stable port, which may be
// taken on the machine a test runs on.
import { readFileSync } from 'node:fs'
import { Front } from '../../front.mjs'

const front = new Front(JSON.parse(readFileSync(process.env.ZWRM_AGENTD_CONFIG, 'utf8')), { brokerPort: 0 })
process.on('SIGTERM', () => void front.stop().finally(() => process.exit(0)))
console.log(`listening on ${await front.listen(undefined, '127.0.0.1')}`)
