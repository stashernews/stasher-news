import { readContributorDecision, selectNextContributorRun } from '@/lib/contributorNextRun'

const text = v => typeof v === 'string' ? v : null
const date = v => v != null && !isNaN(new Date(v).getTime()) ? new Date(v).toISOString() : null
const number = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null
const integer = v => Number.isInteger(v) && v >= 0 && v <= 2147483647 ? v : null

// A live selection is computed in-process, so its trustedTipperIds are trusted
// as-is (validated only as ids), unlike stored snapshot rows.
function liveTrustedIds (w) {
  const ids = Array.isArray(w.trustedTipperIds) ? w.trustedTipperIds : []
  return ids.filter(id => integer(id) != null && id >= 1)
}

// Map one selection winner to the AdminContributorScoredPost shape. Shares and
// trims stay empty: the next run has not been allocated yet.
function livePost (w, rank, label, tipperNames) {
  return {
    itemId: w.itemId,
    authorId: w.authorId,
    title: label?.deletedAt ? null : label?.title ?? null,
    authorName: label?.user?.name ?? null,
    available: !!label && !label.deletedAt,
    turf: text(w.turf),
    rank,
    qualifies: typeof w.qualifies === 'boolean' ? w.qualifies : null,
    tippers: integer(w.tipperCount),
    trustedTippers: integer(w.trustedTippers),
    trustedTipperAccounts: liveTrustedIds(w).map(id => ({ id, name: text(tipperNames.get(id)) })),
    base: number(w.base),
    breadth: number(w.B),
    commenters: integer(w.E),
    commentMultiplier: number(w.G),
    score: number(w.S),
    words: integer(Math.round(w.words)),
    lengthMultiplier: number(w.L),
    weight: number(w.weight),
    rawShare: null,
    share: null,
    trims: []
  }
}

// The admin view of the upcoming run: the same selection the distributor runs,
// resolved with live labels. Pure so the mapping is testable without a database.
export function contributorNextRunView ({ decision, selection = null, labels = new Map(), tipperNames = new Map(), warnings = [] }) {
  const winners = Array.isArray(selection?.winners) ? selection.winners : []
  return {
    mode: decision.effectiveMode,
    configuredMode: decision.configuredMode ?? 'UNKNOWN',
    windowStart: date(selection?.window?.[0]),
    windowEnd: date(selection?.window?.[1]),
    catchUpWeeks: integer(selection?.catchUpWeeks),
    candidates: integer(selection?.candidates),
    eligible: integer(selection?.eligible),
    qualifying: integer(selection?.qualifying),
    nearMisses: integer(selection?.nearMisses),
    exclusions: Object.entries(selection?.ineligible ?? {}).filter(([, n]) => integer(n) != null).map(([reason, count]) => ({ reason, count })),
    warnings,
    posts: winners.map((w, i) => livePost(w, i + 1, labels.get(w.itemId), tipperNames))
  }
}

export async function readContributorNextRun (models, { select = selectNextContributorRun } = {}) {
  const decision = await readContributorDecision(models)
  const warnings = (Array.isArray(decision.resolved?.errors) ? decision.resolved.errors : [])
    .filter(e => typeof e === 'string').map(e => `Config: ${e}`)
  if (decision.effectiveMode === 'OFF') return contributorNextRunView({ decision, warnings })

  let selection = null
  try {
    selection = await select(models, decision)
  } catch (err) {
    warnings.push(`The next run could not be computed: ${err?.message ?? 'unknown error'}`)
    return contributorNextRunView({ decision, warnings })
  }

  const winners = Array.isArray(selection?.winners) ? selection.winners : []
  const labels = winners.length
    ? new Map((await models.item.findMany({ where: { id: { in: winners.map(w => w.itemId) } }, select: { id: true, title: true, deletedAt: true, user: { select: { name: true } } } })).map(row => [row.id, row]))
    : new Map()
  const tipperIds = [...new Set(winners.flatMap(w => liveTrustedIds(w)))]
  const tippers = tipperIds.length ? await models.user.findMany({ where: { id: { in: tipperIds } }, select: { id: true, name: true } }) : []
  const tipperNames = new Map(tippers.map(user => [user.id, user.name]))
  return contributorNextRunView({ decision, selection, labels, tipperNames, warnings })
}
