// Reconcile existing territoryBilling queue rows with the billing deadlines the
// current worker uses. --check is read-only; --apply repairs created jobs only
// and never deletes retry/active work. Run with:
//   ./node_modules/.bin/tsx --tsconfig jsconfig.json scripts/reconcile-territory-billing.js --check
//   ./node_modules/.bin/tsx --tsconfig jsconfig.json scripts/reconcile-territory-billing.js --apply

import { PrismaClient } from '@prisma/client'
import { pathToFileURL } from 'node:url'
import { REQUEST_ANCHORED_FEE_TYPES } from '@/lib/territory'
import { nextCheckAt, replaceTerritoryBillingJob } from '@/api/payIn/lib/scheduleTerritoryBilling'
import { lockTerritoryBillingSub, readTerritoryBillingCoverage } from '@/api/payIn/lib/territoryBillingState'

const OVERDUE_GRACE_MS = 15 * 60 * 1000

export function parseCliArgs (argv) {
  if (!Array.isArray(argv)) throw new Error('usage: reconcile-territory-billing.js [--check | --apply]')
  if (argv.length === 0 || (argv.length === 1 && argv[0] === '--check')) return { apply: false }
  if (argv.length === 1 && argv[0] === '--apply') return { apply: true }
  throw new Error('usage: reconcile-territory-billing.js [--check | --apply]')
}

function inScope (sub) {
  if (!sub || sub.billingStatus !== 'PENDING_FEE') return false
  if (sub.pendingBillingExpiresAt != null || sub.pendingBillingType != null) return true
  return !!sub.billingPayIn && REQUEST_ANCHORED_FEE_TYPES.includes(sub.billingPayIn.payInType)
}

function batchWhere (cursor) {
  return {
    billingStatus: 'PENDING_FEE',
    ...(cursor != null && { id: { gt: cursor } }),
    OR: [
      { pendingBillingExpiresAt: { not: null } },
      { pendingBillingType: { not: null } },
      { billingPayIn: { is: { payInType: { in: REQUEST_ANCHORED_FEE_TYPES } } } }
    ]
  }
}

async function fetchJobs (tx, subName) {
  return await tx.$queryRaw`
    SELECT id::text AS id, state::text AS state, startafter, keepuntil
    FROM pgboss.job
    WHERE name = 'territoryBilling' AND data->>'subName' = ${subName}
      AND state IN ('created', 'retry', 'active')
    ORDER BY startafter, id`
}

function assessJobs (jobs, requiredCheck, now) {
  if (!requiredCheck) return { needsSchedule: false }
  const created = jobs.filter(job => job.state === 'created')
  const retries = jobs.filter(job => job.state === 'retry')
  const actives = jobs.filter(job => job.state === 'active')
  const checkMs = new Date(requiredCheck).getTime()
  const nowMs = new Date(now).getTime()
  const viableCreated = created.length === 1 &&
    new Date(created[0].startafter).getTime() <= checkMs &&
    new Date(created[0].keepuntil).getTime() > new Date(created[0].startafter).getTime() &&
    new Date(created[0].keepuntil).getTime() > nowMs
  if (viableCreated) return { needsSchedule: false }

  // A retry counts only when due by the required check plus 15 minutes and
  // retained through that time. A running job can stand on an already-due row.
  const retryDeadlineMs = checkMs + OVERDUE_GRACE_MS
  const viableRetries = retries.filter(job =>
    new Date(job.startafter).getTime() <= retryDeadlineMs &&
    new Date(job.keepuntil).getTime() > retryDeadlineMs)
  const viableActives = actives.filter(() => checkMs <= nowMs)
  const viableNonCreated = viableRetries.length + viableActives.length
  if (created.length === 0 && viableNonCreated === 1) return { needsSchedule: false }
  return { needsSchedule: true }
}

async function coverageCategory (tx, row) {
  if (!row.billingPayIn) return 'unverified'
  const coverage = await readTerritoryBillingCoverage(tx, row.billingPayIn)
  if (coverage.expected === null) return 'unverified'
  return coverage.received >= coverage.expected ? 'covered' : 'short'
}

function iso (value) {
  return value ? new Date(value).toISOString() : 'null'
}

function reportAnomaly (entry) {
  const observed = entry.jobs.length === 0
    ? 'none'
    : entry.jobs.map(job => `${job.state}:${iso(job.startafter)}:${iso(job.keepuntil)}`).join(',')
  console.log(
    `territoryBilling anomaly subId=${entry.row.id} subName=${entry.row.name} ` +
    `payInId=${entry.row.billingPayInId ?? 'null'} expectedCheck=${iso(entry.requiredCheck)} ` +
    `overdue=${entry.overdue ? 'yes' : 'no'} needsSchedule=${entry.health.needsSchedule ? 'yes' : 'no'} ` +
    `coverage=${entry.coverage} observed=${observed}`
  )
}

async function readBatch (models, cursor, batchSize, now, apply) {
  return await models.$transaction(async tx => {
    if (!apply) await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
    const rows = await tx.sub.findMany({
      where: batchWhere(cursor),
      orderBy: { id: 'asc' },
      take: batchSize,
      include: { billingPayIn: true }
    })
    const entries = []
    for (const row of rows) {
      const requiredCheck = await nextCheckAt(tx, row, now)
      const jobs = await fetchJobs(tx, row.name)
      const health = assessJobs(jobs, requiredCheck, now)
      const overdue = !!requiredCheck && now.getTime() - new Date(requiredCheck).getTime() > OVERDUE_GRACE_MS
      const coverage = await coverageCategory(tx, row)
      entries.push({ row, requiredCheck, jobs, health, overdue, coverage })
    }
    return entries
  })
}

export async function reconcileTerritoryBilling (models, { apply = false, now = new Date(), batchSize = 100 } = {}) {
  const summary = {
    scanned: 0,
    rescheduled: 0,
    needsSchedule: 0,
    overdue: 0,
    coveredPending: 0,
    unverifiedQuote: 0
  }
  let cursor = null
  while (true) {
    const entries = await readBatch(models, cursor, batchSize, now, apply)
    if (entries.length === 0) break
    for (const entry of entries) {
      summary.scanned += 1
      if (entry.overdue) summary.overdue += 1
      if (entry.coverage === 'covered') summary.coveredPending += 1
      if (entry.coverage === 'unverified') summary.unverifiedQuote += 1
      if (entry.health.needsSchedule) summary.needsSchedule += 1
      if (!apply && (entry.health.needsSchedule || entry.overdue || entry.coverage !== 'short')) {
        reportAnomaly(entry)
      }
      if (apply && entry.health.needsSchedule) {
        const changed = await models.$transaction(async tx => {
          const locked = await lockTerritoryBillingSub(tx, entry.row.name)
          if (!inScope(locked)) return false
          const check = await nextCheckAt(tx, locked, now)
          const freshJobs = await fetchJobs(tx, locked.name)
          const freshHealth = assessJobs(freshJobs, check, now)
          if (!freshHealth.needsSchedule) return false
          await replaceTerritoryBillingJob(tx, locked.name, check)
          return true
        })
        if (changed) summary.rescheduled += 1
      }
    }
    if (entries.length < batchSize) break
    cursor = entries[entries.length - 1].row.id
  }
  return summary
}

async function main () {
  const { apply } = parseCliArgs(process.argv.slice(2))
  const models = new PrismaClient()
  try {
    const result = await reconcileTerritoryBilling(models, { apply })
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'check', ...result }))
  } finally {
    await models.$disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(err?.message || 'reconcile-territory-billing failed')
    process.exitCode = 1
  })
}
