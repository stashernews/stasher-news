import { resolveContributorPoolConfig } from '@/lib/contributorPool'
import { resolveCuratorBudgetConfig } from '@/lib/curatorBudget'
import { resolveExcludedCuratorIds } from '@/worker/curatorShares'
import { nextUtcWeekStart } from '@/lib/utcWeek'
import { selectContributorCandidates } from '@/worker/contributorPoolRun'

// The mode decision shared by every reader of the upcoming contributor run
// (the public rewards page and the admin next-run view), so they cannot drift
// on mode, window or exclusions.
export async function readContributorDecision (models) {
  const config = await models.platformFeeConfig.findUnique({ where: { id: 1 } })
  const resolved = resolveContributorPoolConfig(config)
  // Report the raw configured mode on an invalid config, mirroring the
  // distributor's decideContributorMode. The effective mode still fails
  // closed to OFF.
  const configuredMode = resolved.ok ? resolved.mode : config?.contributorPoolMode ?? null
  const resolvedMode = resolved.ok ? resolved.mode : 'OFF'
  let effectiveMode = resolvedMode
  // ACTIVE only pays while the curator budget is ACTIVE too; otherwise the run
  // behaves as SHADOW (a planning fallback on the day cannot be known here).
  if (resolvedMode === 'ACTIVE') {
    const curator = resolveCuratorBudgetConfig(config)
    if (!curator.ok || curator.mode !== 'ACTIVE') effectiveMode = 'SHADOW'
  }
  return {
    configuredMode,
    effectiveMode,
    resolved,
    excludedCuratorIds: resolveExcludedCuratorIds(config?.distributionExcludedCuratorIds),
    // Next Monday 00:00 UTC: the upcoming run's weekStart.
    weekStart: nextUtcWeekStart()
  }
}

// Re-runs the distributor's own selection for the upcoming run.
export async function selectNextContributorRun (models, decision) {
  return selectContributorCandidates(models, {
    weekStart: decision.weekStart,
    decision: { configuredMode: decision.configuredMode, effectiveMode: decision.effectiveMode, resolved: decision.resolved },
    excludedCuratorIds: decision.excludedCuratorIds
  })
}
