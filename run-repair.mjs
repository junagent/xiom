import { repairChannelAccounts } from './repair-accounts.mjs'
const dryRun = process.argv.includes('--dry-run')
const r = repairChannelAccounts(process.argv[2], { dryRun })
console.log(JSON.stringify(r, null, 2))
