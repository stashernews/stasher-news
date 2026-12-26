// Admin console reads and actions for turf gift campaigns. The rules live in
// lib/turfGift/campaigns.js; this file shapes them for the console, turns
// rule errors into AdminErrors and alerts the ops channel after each change.

import { randomUUID } from 'node:crypto'
import { alert } from '@/lib/alert'
import { logError } from '@/lib/logger'
import { AdminError, validateApplyRequest } from './validate'
import { RULES } from '@/lib/turfGift/rules'
import {
  CampaignError, addRecipients, campaignAllows, campaignStatus, cancelCampaign, closeCampaign,
  deleteCampaign, issueCampaign, previewCampaign, revokeGift, saveCampaign
} from '@/lib/turfGift/campaigns'

const ACTOR = 'ssh-tunnel'
const PAGE = 50
const iso = date => date?.toISOString() ?? null

async function stats (models, campaignIds) {
  if (!campaignIds.length) return new Map()
  const rows = await models.$queryRaw`
    SELECT "campaignId",
      count(*)::int AS issued,
      count(*) FILTER (WHERE "redeemedAt" IS NOT NULL)::int AS claimed,
      count(*) FILTER (WHERE choice = 'EXTEND')::int AS extended,
      count(*) FILTER (WHERE choice = 'NEW_TURF')::int AS "newTurfs",
      count(*) FILTER (WHERE "revokedAt" IS NOT NULL)::int AS revoked,
      COALESCE(sum("waivedPiconeros"), 0)::text AS waived
    FROM "TurfGift"
    WHERE "campaignId" = ANY(${campaignIds})
    GROUP BY "campaignId"`
  return new Map(rows.map(row => [row.campaignId, row]))
}

function view (campaign, s) {
  const { fields, actions } = campaignAllows(campaign)
  return {
    ...campaign,
    status: campaignStatus(campaign),
    claimableAt: iso(campaign.claimableAt),
    remindAt: iso(campaign.remindAt),
    remindedAt: iso(campaign.remindedAt),
    expiresAt: iso(campaign.expiresAt),
    issuedAt: iso(campaign.issuedAt),
    ruleParams: JSON.stringify(campaign.ruleParams ?? {}),
    issued: s?.issued ?? 0,
    claimed: s?.claimed ?? 0,
    extended: s?.extended ?? 0,
    newTurfs: s?.newTurfs ?? 0,
    revoked: s?.revoked ?? 0,
    waived: s?.waived ?? '0',
    editable: fields,
    actions
  }
}

export async function readGiftCampaigns (models) {
  const campaigns = await models.turfGiftCampaign.findMany({ orderBy: [{ claimableAt: 'desc' }, { id: 'desc' }] })
  const byId = await stats(models, campaigns.map(c => c.id))
  return campaigns.map(c => view(c, byId.get(c.id)))
}

export async function readGiftCampaign (models, slug) {
  const campaign = await models.turfGiftCampaign.findUnique({ where: { slug } })
  if (!campaign) return null
  return view(campaign, (await stats(models, [campaign.id])).get(campaign.id))
}

export async function readGiftRecipients (models, { slug, after = 0 }) {
  const campaign = await models.turfGiftCampaign.findUnique({ where: { slug }, select: { id: true, expiresAt: true } })
  if (!campaign) throw new AdminError('VALIDATION_ERROR', 'campaign not found')
  const rows = await models.$queryRaw`
    SELECT g.id, g."userId", u.name, g."billingType", g."ownerTier", g.choice, g."subName",
      g."redeemedAt", g."revokedAt"
    FROM "TurfGift" g JOIN users u ON u.id = g."userId"
    WHERE g."campaignId" = ${campaign.id} AND g.id > ${after}
    ORDER BY g.id
    LIMIT ${PAGE + 1}`
  const state = g => g.redeemedAt ? 'claimed' : g.revokedAt ? 'revoked' : campaign.expiresAt < new Date() ? 'expired' : 'unclaimed'
  return {
    rows: rows.slice(0, PAGE).map(g => ({ ...g, state: state(g), redeemedAt: iso(g.redeemedAt), revokedAt: iso(g.revokedAt) })),
    nextAfter: rows.length > PAGE ? rows[PAGE - 1].id : null
  }
}

export function readGiftRules () {
  return Object.entries(RULES).map(([id, rule]) => ({ id, label: rule.label, canAddRecipients: rule.canAddRecipients, params: rule.params }))
}

function parseInput (input) {
  let ruleParams
  try { ruleParams = JSON.parse(input.ruleParams || '{}') } catch { throw new AdminError('VALIDATION_ERROR', 'rule inputs are not valid JSON') }
  return { ...input, ruleParams }
}

export async function previewGiftCampaign (models, input) {
  const preview = await previewCampaign(models, parseInput(input))
  return {
    errors: preview.errors,
    warnings: preview.warnings,
    recipients: preview.recipients.length,
    monthly: preview.counts.MONTHLY ?? 0,
    yearly: preview.counts.YEARLY ?? 0,
    lifetime: preview.counts.ONCE ?? 0,
    waived: String(preview.waivedPiconeros)
  }
}

// Runs one campaign change with a shared audit id, then alerts. A summary
// function that returns null says the change found nothing to do: nothing is
// announced and the action reports that it was not applied.
async function apply (summary, reason, change) {
  validateApplyRequest({ reason, changes: [{ key: 'giftCampaign' }] })
  const applyId = randomUUID()
  let result
  try {
    result = await change({ reason, actor: ACTOR, applyId })
  } catch (error) {
    if (error instanceof CampaignError) throw new AdminError('VALIDATION_ERROR', error.message)
    throw error
  }
  const text = typeof summary === 'function' ? summary(result) : summary
  if (text == null) return { result, applyId: '', applied: false, alertDelivered: false, error: null }
  let alertDelivered = false
  try {
    alertDelivered = await alert('warn', 'Gift campaign changed', `${text}. Reason: ${reason.trim()}. Audit: ${applyId}`, { dedupeKey: applyId }) === true
  } catch (err) {
    logError({ applyId, errorClass: err?.name || 'Error' }, 'admin gift campaign alert failed')
  }
  return { result, applyId, applied: true, alertDelivered, error: null }
}

export async function saveGiftCampaign (models, { input, create, reason }) {
  const { result, ...status } = await apply(
    r => `${r.campaign.slug}: ${r.changed.length ? `saved ${r.changed.join(', ')}` : 'no changes'}`,
    reason, opts => saveCampaign(models, parseInput(input), { ...opts, create }))
  return { ...status, slug: result.campaign.slug, refused: result.refused }
}

// What the ops channel is told about a sent recipients list.
function recipientsSummary (slug, { changed, added }) {
  if (!changed) return null
  return added.length
    ? `${slug}: added ${added.length} recipients`
    : `${slug}: recipients list changed, no vouchers added`
}

export async function giftCampaignAction (models, { slug, action, reason, userName, ruleParams }) {
  const actions = {
    ISSUE: [r => `${slug}: issued ${r.recipients.length} vouchers`, opts => issueCampaign(models, slug, opts)],
    CLOSE: [`${slug}: closed early`, opts => closeCampaign(models, slug, opts)],
    CANCEL: [r => `${slug}: cancelled, ${r.removed} vouchers removed`, opts => cancelCampaign(models, slug, opts)],
    DELETE: [`${slug}: deleted`, opts => deleteCampaign(models, slug, opts)],
    REVOKE: [r => r.alreadyRevoked ? null : `${slug}: revoked ${userName}'s voucher`, opts => revokeGift(models, slug, userName ?? '', opts)],
    ADD_RECIPIENTS: [r => recipientsSummary(slug, r), opts => addRecipients(models, slug, parseInput({ ruleParams }).ruleParams, opts)]
  }
  if (!actions[action]) throw new AdminError('VALIDATION_ERROR', 'unknown action')
  const { result, ...status } = await apply(actions[action][0], reason, actions[action][1])
  return { ...status, warnings: result.warnings ?? [], count: result.recipients?.length ?? result.added?.length ?? result.removed ?? null }
}
