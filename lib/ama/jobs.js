// Queue inserts for AMA pushes. Each job carries the AMA start it was scheduled
// for and does nothing if the start changed, so edits only add jobs. keepuntil
// is runAt + 14 days and retries match BOSS_RETRY, as for the gift campaign jobs.

import { BOSS_RETRY } from '@/lib/constants'
import { STARTING_NOTICE_MS } from './rules'

// When each job runs, relative to the AMA's start; the invite runs at once.
const OFFSET_MS = { amaInvite: null, amaStarting: -STARTING_NOTICE_MS, amaLive: 0 }

export async function scheduleAmaJob (tx, name, amaId, startsAt, userIds = null) {
  if (!(name in OFFSET_MS)) throw new Error(`unknown AMA job ${name}`)
  const at = new Date(startsAt)
  const offset = OFFSET_MS[name]
  const runAt = new Date(offset == null ? Date.now() : Math.max(at.getTime() + offset, Date.now()))
  const data = { amaId, at: at.toISOString(), ...(userIds && { userIds }) }
  const { retryLimit, retryDelay, retryBackoff } = BOSS_RETRY
  await tx.$executeRaw`
    INSERT INTO pgboss.job (id, name, data, startafter, keepuntil, priority, retrylimit, retrydelay, retrybackoff)
    VALUES (gen_random_uuid(), ${name}, ${JSON.stringify(data)}::jsonb, ${runAt}::timestamptz,
      ${runAt}::timestamptz + interval '14 days', 0, ${retryLimit}, ${retryDelay}, ${retryBackoff})`
}
