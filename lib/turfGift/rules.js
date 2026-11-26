// Eligibility rules for turf gift campaigns. Each rule declares the inputs it
// needs (so the admin console can validate and render them)
// and resolves a campaign's recipients: [{ userId, name, billingType, ownerTier }].
// Every period is capped by the campaign's maxPeriod.

import { Prisma } from '@prisma/client'

export const PERIODS = ['MONTHLY', 'YEARLY', 'ONCE']
const PERIOD_WORDS = {
  month: 'MONTHLY',
  monthly: 'MONTHLY',
  year: 'YEARLY',
  yearly: 'YEARLY',
  lifetime: 'ONCE',
  once: 'ONCE'
}

export const capPeriod = (period, maxPeriod) =>
  PERIODS.indexOf(period) > PERIODS.indexOf(maxPeriod) ? maxPeriod : period

const isDate = value => typeof value === 'string' && !Number.isNaN(Date.parse(value))

export const RULES = {
  // Users who own a paid-up turf created before the snapshot. The gift period
  // is the highest billing tier they own, capped by the campaign. Ownership
  // and billing state are read when the campaign is issued.
  'highest-tier': {
    label: 'Turf owners: highest tier owned',
    params: [{ key: 'snapshot', label: 'Turfs created before (UTC)', type: 'datetime' }],
    canAddRecipients: false,
    validate (params) {
      return isDate(params?.snapshot) ? [] : ['snapshot must be a date']
    },
    async resolve (models, params, { maxPeriod }) {
      const rows = await models.$queryRaw`
        SELECT u.id AS "userId", u.name,
          CASE
            WHEN bool_or(s."billingType" = 'ONCE') THEN 'ONCE'
            WHEN bool_or(s."billingType" = 'YEARLY') THEN 'YEARLY'
            ELSE 'MONTHLY'
          END AS "ownerTier"
        FROM "Sub" s
        JOIN users u ON u.id = s."userId"
        WHERE s."billingStatus" = 'PAID'
          AND s.status <> 'STOPPED'
          AND s.created_at < ${new Date(params.snapshot)}
        GROUP BY u.id, u.name
        ORDER BY u.id`
      return {
        recipients: rows.map(row => ({
          userId: row.userId,
          name: row.name,
          ownerTier: row.ownerTier,
          billingType: capPeriod(row.ownerTier, maxPeriod)
        })),
        warnings: []
      }
    }
  },

  // An explicit list, one "name period" per line (period: month, year or
  // lifetime). Unknown names, bad periods, periods over the cap and repeats
  // are skipped with a warning.
  'selected-users': {
    label: 'Selected users',
    params: [{ key: 'recipients', label: 'Recipients (name and month, year or lifetime per line)', type: 'lines' }],
    canAddRecipients: true,
    validate (params) {
      return typeof params?.recipients === 'string' && params.recipients.trim()
        ? []
        : ['recipients must list at least one user']
    },
    async resolve (models, params, { maxPeriod }) {
      const warnings = []
      const wanted = []
      params.recipients.split('\n').forEach((raw, index) => {
        const line = raw.trim()
        if (!line) return
        const [name, word, ...rest] = line.split(/[\s,]+/)
        const period = PERIOD_WORDS[word?.toLowerCase()]
        if (!period || rest.length) {
          warnings.push(`line ${index + 1}: expected "name month|year|lifetime", got "${line}"`)
        } else if (PERIODS.indexOf(period) > PERIODS.indexOf(maxPeriod)) {
          warnings.push(`line ${index + 1}: ${name} asks for ${word}, longer than the campaign allows`)
        } else {
          wanted.push({ line: index + 1, name: name.replace(/^@/, ''), period })
        }
      })
      const names = [...new Set(wanted.map(w => w.name.toLowerCase()))]
      const users = names.length
        ? await models.$queryRaw`SELECT id, name FROM users WHERE lower(name) IN (${Prisma.join(names)})`
        : []
      const byName = new Map(users.map(u => [u.name.toLowerCase(), u]))
      const seen = new Set()
      const recipients = []
      for (const w of wanted) {
        const user = byName.get(w.name.toLowerCase())
        if (!user) {
          warnings.push(`line ${w.line}: no user named "${w.name}"`)
        } else if (seen.has(user.id)) {
          warnings.push(`line ${w.line}: ${user.name} is listed more than once; the first line counts`)
        } else {
          seen.add(user.id)
          recipients.push({ userId: user.id, name: user.name, billingType: w.period, ownerTier: null })
        }
      }
      return { recipients, warnings }
    }
  }
}
