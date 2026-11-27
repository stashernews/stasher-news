// Turf gift campaign operations used by the admin console. Every write runs
// in one transaction and records AdminConfigChange rows (store
// 'turfGiftCampaign') with the operator's reason.

import { randomUUID } from 'node:crypto'
import { RULES, PERIODS } from './rules'
import { territoryFeePiconeros } from '@/api/monero/territoryFee'
import { BOSS_RETRY } from '@/lib/constants'

const CHOICES = ['EXTEND', 'NEW_TURF']
const SLUG = /^[a-z0-9][a-z0-9-]{2,63}$/
export const MAX_MESSAGE_LENGTH = 280
export const MAX_NAME_LENGTH = 60

export class CampaignError extends Error {}

const toDate = value => value == null || value === '' ? null : new Date(value)
const same = (a, b) => (a?.getTime?.() ?? a ?? null) === (b?.getTime?.() ?? b ?? null)

// DRAFT and CANCELLED are stored; an issued campaign is scheduled, open or
// closed depending on the clock.
export function campaignStatus (campaign, now = new Date()) {
  if (campaign.status !== 'ISSUED') return campaign.status
  if (now < campaign.claimableAt) return 'SCHEDULED'
  if (now <= campaign.expiresAt) return 'OPEN'
  return 'CLOSED'
}

// Normalizes admin console input into model fields.
export function normalizeCampaign (input) {
  return {
    slug: String(input.slug ?? '').trim(),
    name: String(input.name ?? '').trim(),
    message: String(input.message ?? '').trim(),
    claimableAt: toDate(input.claimableAt),
    remindAt: toDate(input.remindAt),
    expiresAt: toDate(input.expiresAt),
    rule: input.rule,
    ruleParams: input.ruleParams ?? {},
    maxPeriod: input.maxPeriod,
    choices: [...new Set(input.choices ?? [])]
  }
}

export function validateCampaign (c, now = new Date()) {
  const errors = []
  const bad = d => !d || Number.isNaN(d.getTime())
  if (!SLUG.test(c.slug)) errors.push('slug must be 3-64 lowercase letters, numbers or dashes')
  if (!c.name || c.name.length > MAX_NAME_LENGTH) errors.push(`name must be 1-${MAX_NAME_LENGTH} characters`)
  if (!c.message || c.message.length > MAX_MESSAGE_LENGTH) errors.push(`message must be 1-${MAX_MESSAGE_LENGTH} characters`)
  if (bad(c.claimableAt)) errors.push('start date is missing or invalid')
  if (bad(c.expiresAt)) errors.push('deadline is missing or invalid')
  if (c.remindAt && bad(c.remindAt)) errors.push('reminder date is invalid')
  if (!errors.length) {
    if (c.expiresAt <= c.claimableAt) errors.push('deadline must be after the start')
    if (c.expiresAt <= now) errors.push('deadline must be in the future')
    if (c.remindAt && (c.remindAt <= c.claimableAt || c.remindAt >= c.expiresAt)) {
      errors.push('reminder must fall between the start and the deadline')
    }
  }
  if (!PERIODS.includes(c.maxPeriod)) errors.push('longest period must be MONTHLY, YEARLY or ONCE')
  if (!c.choices.length || c.choices.some(choice => !CHOICES.includes(choice))) {
    errors.push('choices must be one or both of EXTEND and NEW_TURF')
  }
  if (c.maxPeriod === 'ONCE' && !c.choices.includes('NEW_TURF')) {
    errors.push('lifetime vouchers can only start a new turf: allow NEW_TURF or lower the longest period')
  }
  const rule = RULES[c.rule]
  if (!rule) errors.push(`unknown rule "${c.rule}"`)
  else errors.push(...rule.validate(c.ruleParams))
  return errors
}

function assertValid (c) {
  const errors = validateCampaign(c)
  if (errors.length) throw new CampaignError(errors.join('; '))
}

async function waivedEstimate (models, recipients) {
  const config = await models.platformFeeConfig.findUnique({ where: { id: 1 } })
  return recipients.reduce((sum, r) => sum + territoryFeePiconeros(r.billingType, config), 0n)
}

// Runs the rule without writing anything.
export async function previewCampaign (models, input) {
  const c = normalizeCampaign(input)
  const errors = validateCampaign(c)
  if (errors.length) return { errors, recipients: [], warnings: [], counts: {}, waivedPiconeros: 0n }
  const { recipients, warnings } = await RULES[c.rule].resolve(models, c.ruleParams, c)
  const counts = Object.fromEntries(PERIODS.map(p => [p, recipients.filter(r => r.billingType === p).length]))
  return { errors, recipients, warnings, counts, waivedPiconeros: await waivedEstimate(models, recipients) }
}

function audit (tx, campaign, field, oldValue, newValue, { reason, actor, applyId }) {
  if (!reason?.trim()) throw new CampaignError('a reason is required')
  return tx.adminConfigChange.create({
    data: {
      applyId: applyId ?? randomUUID(),
      actor,
      store: 'turfGiftCampaign',
      field,
      targetId: campaign.slug,
      oldValue: String(oldValue ?? ''),
      newValue: String(newValue ?? ''),
      reason: reason.trim()
    }
  })
}

// Announce and remind jobs carry the date they were scheduled for and do
// nothing if the campaign's date has since changed, so edits only ever add
// jobs and never need to find and remove old ones. A job never runs before
// now; userIds limits it to those recipients. keepuntil follows pg-boss's own
// rule (start + 14 days): nothing puts a gift job back, so a worker that is
// down, or not yet on this code, when the job is due must still find it.
// Retries match BOSS_RETRY, as for jobs sent through pg-boss.
async function scheduleJob (tx, name, campaignId, at, userIds = null) {
  if (!at) return
  const runAt = new Date(Math.max(at, Date.now()))
  const data = { campaignId, at: at.toISOString(), ...(userIds && { userIds }) }
  const { retryLimit, retryDelay, retryBackoff } = BOSS_RETRY
  await tx.$executeRaw`
    INSERT INTO pgboss.job (id, name, data, startafter, keepuntil, priority, retrylimit, retrydelay, retrybackoff)
    VALUES (gen_random_uuid(), ${name}, ${JSON.stringify(data)}::jsonb, ${runAt}::timestamptz,
      ${runAt}::timestamptz + interval '14 days', 0, ${retryLimit}, ${retryDelay}, ${retryBackoff})`
}

async function load (tx, slug, { lock = false } = {}) {
  const [row] = lock
    ? await tx.$queryRaw`SELECT id FROM "TurfGiftCampaign" WHERE slug = ${slug} FOR UPDATE`
    : await tx.$queryRaw`SELECT id FROM "TurfGiftCampaign" WHERE slug = ${slug}`
  if (!row) return null
  return tx.turfGiftCampaign.findUnique({ where: { id: row.id } })
}

async function mustLoad (tx, slug) {
  const campaign = await load(tx, slug, { lock: true })
  if (!campaign) throw new CampaignError(`no campaign "${slug}"`)
  return campaign
}

const FIELDS = ['name', 'message', 'claimableAt', 'remindAt', 'expiresAt', 'rule', 'ruleParams', 'maxPeriod', 'choices']
const fmt = value => value instanceof Date ? value.toISOString() : typeof value === 'object' ? JSON.stringify(value) : value

// Which fields an issued campaign may still change, and when.
function editRefusal (campaign, field, value, now) {
  const status = campaignStatus(campaign, now)
  if (status === 'CLOSED' || status === 'CANCELLED') return `${field}: the campaign is ${status.toLowerCase()}`
  switch (field) {
    case 'name':
    case 'message':
      return null
    case 'claimableAt':
      if (status !== 'SCHEDULED') return 'start: the campaign has already started'
      return value > now ? null : 'start: must be in the future'
    case 'remindAt':
      if (campaign.remindedAt) return 'reminder: already sent'
      return !value || value > now ? null : 'reminder: must be in the future'
    case 'expiresAt':
      return value > now ? null : 'deadline: must be in the future'
    default:
      return `${field}: locked once vouchers are issued`
  }
}

// The fields and actions the campaign's current status allows, for the
// admin console to enable. The functions below enforce the same rules.
export function campaignAllows (campaign, now = new Date()) {
  const status = campaignStatus(campaign, now)
  const live = status === 'SCHEDULED' || status === 'OPEN'
  const fields = status === 'DRAFT'
    ? FIELDS
    : live
      ? ['name', 'message', 'expiresAt', ...(status === 'SCHEDULED' ? ['claimableAt'] : []), ...(campaign.remindedAt ? [] : ['remindAt'])]
      : []
  const actions = {
    DRAFT: ['issue', 'delete'],
    SCHEDULED: ['cancel', 'revoke'],
    OPEN: ['close', 'revoke'],
    CLOSED: [],
    CANCELLED: ['delete']
  }[status]
  if (live && RULES[campaign.rule]?.canAddRecipients) actions.push('addRecipients')
  return { fields, actions }
}

// With opts.create, creates a draft and refuses an id already in use.
// Otherwise edits the campaign with that id: anything while it's a draft,
// or the edits an issued campaign still allows. A campaign's id never
// changes. Returns the edits it refused instead of failing on them.
export async function saveCampaign (models, input, opts) {
  const c = normalizeCampaign(input)
  assertValid(c)
  return models.$transaction(async tx => {
    const existing = await load(tx, c.slug, { lock: true })
    if (existing && opts.create) throw new CampaignError(`a campaign with the id "${c.slug}" already exists`)
    if (!existing && !opts.create) throw new CampaignError(`no campaign "${c.slug}"`)
    if (!existing) {
      const campaign = await tx.turfGiftCampaign.create({ data: c })
      await audit(tx, campaign, 'create', null, 'DRAFT', opts)
      return { campaign, changed: ['create'], refused: [] }
    }
    const now = new Date()
    const changed = []
    const refused = []
    const data = {}
    for (const field of FIELDS) {
      const before = existing[field]
      const after = c[field]
      const equal = field === 'ruleParams' || field === 'choices'
        ? JSON.stringify(before) === JSON.stringify(after)
        : same(before, after)
      if (equal) continue
      if (existing.status === 'DRAFT') {
        data[field] = after
        changed.push(field)
        continue
      }
      // An issued "selected users" campaign takes new recipients through
      // addRecipients, which also stores the new list.
      if (field === 'ruleParams' && existing.status === 'ISSUED' && RULES[existing.rule].canAddRecipients) continue
      const refusal = editRefusal(existing, field, after, now)
      if (refusal) refused.push(refusal)
      else {
        data[field] = after
        changed.push(field)
      }
    }
    // the dates the campaign will have after this save, accepted edits
    // applied to the stored ones
    if (existing.status === 'ISSUED') {
      const start = data.claimableAt ?? existing.claimableAt
      const end = data.expiresAt ?? existing.expiresAt
      const remind = 'remindAt' in data ? data.remindAt : existing.remindAt
      if (start >= end) throw new CampaignError('deadline must be after the start')
      if (remind && !existing.remindedAt && (remind <= start || remind >= end)) {
        throw new CampaignError('reminder must fall between the start and the deadline')
      }
    }
    if (!changed.length) return { campaign: existing, changed, refused }
    const applyId = opts.applyId ?? randomUUID()
    for (const field of changed) {
      await audit(tx, existing, field, fmt(existing[field]), fmt(data[field]), { ...opts, applyId })
    }
    const campaign = await tx.turfGiftCampaign.update({ where: { id: existing.id }, data })
    if (campaign.status === 'ISSUED') {
      if (data.claimableAt) await scheduleJob(tx, 'turfGiftAnnounce', campaign.id, campaign.claimableAt)
      if ('remindAt' in data) await scheduleJob(tx, 'turfGiftRemind', campaign.id, campaign.remindAt)
    }
    return { campaign, changed, refused }
  })
}

// Creates the vouchers and schedules the announcement and reminder.
export async function issueCampaign (models, slug, opts) {
  return models.$transaction(async tx => {
    const campaign = await mustLoad(tx, slug)
    if (campaign.status !== 'DRAFT') throw new CampaignError('only a draft can be issued')
    assertValid(campaign)
    const { recipients, warnings } = await RULES[campaign.rule].resolve(tx, campaign.ruleParams, campaign)
    if (!recipients.length) throw new CampaignError('the rule found no recipients')
    await tx.turfGift.createMany({
      data: recipients.map(r => ({ campaignId: campaign.id, userId: r.userId, billingType: r.billingType, ownerTier: r.ownerTier })),
      skipDuplicates: true
    })
    const issued = await tx.turfGiftCampaign.update({
      where: { id: campaign.id },
      data: { status: 'ISSUED', issuedAt: new Date() }
    })
    await audit(tx, campaign, 'issue', 'DRAFT', `ISSUED (${recipients.length} vouchers)`, opts)
    await scheduleJob(tx, 'turfGiftAnnounce', issued.id, issued.claimableAt)
    await scheduleJob(tx, 'turfGiftRemind', issued.id, issued.remindAt)
    return { campaign: issued, recipients, warnings }
  }, { timeout: 30000 })
}

// For rules that allow it: issues vouchers to people newly on the list. People
// removed from the list keep their vouchers (revoke them instead), and people
// already holding one keep its period. The stored list follows what was sent,
// and a change to it is recorded whether or not anyone was added.
export async function addRecipients (models, slug, ruleParams, opts) {
  return models.$transaction(async tx => {
    const campaign = await mustLoad(tx, slug)
    const status = campaignStatus(campaign)
    if (status !== 'SCHEDULED' && status !== 'OPEN') throw new CampaignError(`recipients can't be added while the campaign is ${status.toLowerCase()}`)
    const rule = RULES[campaign.rule]
    if (!rule.canAddRecipients) throw new CampaignError('this campaign\'s rule fixes its recipients at issue')
    const errors = rule.validate(ruleParams)
    if (errors.length) throw new CampaignError(errors.join('; '))
    const { recipients, warnings } = await rule.resolve(tx, ruleParams, campaign)
    const held = new Set((await tx.turfGift.findMany({ where: { campaignId: campaign.id }, select: { userId: true } })).map(g => g.userId))
    const added = recipients.filter(r => !held.has(r.userId))
    const listChanged = JSON.stringify(ruleParams) !== JSON.stringify(campaign.ruleParams)
    if (listChanged) {
      await audit(tx, campaign, 'ruleParams', fmt(campaign.ruleParams), fmt(ruleParams), opts)
      await tx.turfGiftCampaign.update({ where: { id: campaign.id }, data: { ruleParams } })
    }
    if (added.length) {
      await tx.turfGift.createMany({
        data: added.map(r => ({ campaignId: campaign.id, userId: r.userId, billingType: r.billingType, ownerTier: r.ownerTier })),
        skipDuplicates: true
      })
      await audit(tx, campaign, 'addRecipients', null, added.map(r => `${r.name} ${r.billingType}`).join(', '), opts)
      if (status === 'OPEN') await scheduleJob(tx, 'turfGiftAnnounce', campaign.id, campaign.claimableAt, added.map(r => r.userId))
    }
    return { campaign, added, warnings, changed: listChanged || added.length > 0 }
  })
}

export async function revokeGift (models, slug, userName, opts) {
  return models.$transaction(async tx => {
    const campaign = await mustLoad(tx, slug)
    const status = campaignStatus(campaign)
    if (status !== 'SCHEDULED' && status !== 'OPEN') throw new CampaignError(`vouchers can't be revoked while the campaign is ${status.toLowerCase()}`)
    const [gift] = await tx.$queryRaw`
      SELECT g.id, g."redeemedAt", g."revokedAt"
      FROM "TurfGift" g JOIN users u ON u.id = g."userId"
      WHERE g."campaignId" = ${campaign.id} AND lower(u.name) = lower(${userName})
      FOR UPDATE OF g`
    if (!gift) throw new CampaignError(`${userName} has no voucher in this campaign`)
    if (gift.redeemedAt) throw new CampaignError('a claimed gift can\'t be revoked')
    if (gift.revokedAt) return { campaign, alreadyRevoked: true }
    await tx.turfGift.update({ where: { id: gift.id }, data: { revokedAt: new Date() } })
    await audit(tx, campaign, 'revoke', userName, 'revoked', opts)
    return { campaign }
  })
}

// Ends an open campaign now. Unclaimed vouchers expire; claimed gifts stay.
export async function closeCampaign (models, slug, opts) {
  return models.$transaction(async tx => {
    const campaign = await mustLoad(tx, slug)
    if (campaignStatus(campaign) !== 'OPEN') throw new CampaignError('only an open campaign can be closed early; cancel a scheduled one')
    const now = new Date()
    const closed = await tx.turfGiftCampaign.update({ where: { id: campaign.id }, data: { expiresAt: now, closedEarly: true } })
    await audit(tx, campaign, 'close', campaign.expiresAt.toISOString(), now.toISOString(), opts)
    return { campaign: closed }
  })
}

// Removes every voucher of a campaign nobody has been told about yet.
export async function cancelCampaign (models, slug, opts) {
  return models.$transaction(async tx => {
    const campaign = await mustLoad(tx, slug)
    if (campaignStatus(campaign) !== 'SCHEDULED') throw new CampaignError('only a scheduled campaign can be cancelled; close an open one')
    const { count } = await tx.turfGift.deleteMany({ where: { campaignId: campaign.id } })
    const cancelled = await tx.turfGiftCampaign.update({ where: { id: campaign.id }, data: { status: 'CANCELLED' } })
    await audit(tx, campaign, 'cancel', `ISSUED (${count} vouchers)`, 'CANCELLED', opts)
    return { campaign: cancelled, removed: count }
  })
}

export async function deleteCampaign (models, slug, opts) {
  return models.$transaction(async tx => {
    const campaign = await mustLoad(tx, slug)
    if (campaign.status !== 'DRAFT' && campaign.status !== 'CANCELLED') {
      throw new CampaignError('only a draft or cancelled campaign can be deleted')
    }
    await audit(tx, campaign, 'delete', campaign.status, 'deleted', opts)
    await tx.turfGiftCampaign.delete({ where: { id: campaign.id } })
    return { campaign }
  })
}
