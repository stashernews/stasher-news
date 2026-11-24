// Display model for the creator rewards section on /rewards. Pure so the wording is testable
// without rendering. Never reads scores: the query does not expose them.

// null hides the section (OFF, or no data yet).
export function contributorSectionModel (pool) {
  const mode = pool?.mode ?? 'OFF'
  if (mode === 'OFF') return null

  const shadow = mode === 'SHADOW'
  // Both preview lists are shadow-only: an active pool shows neither, and a
  // shadow pool never previews a run that paid.
  const previewResults = shadow && pool.lastRun?.mode === 'SHADOW'
  return {
    mode,
    shadow,
    intro: shadow
      ? 'Creator rewards are in shadow mode: candidates are ranked and recorded, but nothing is paid yet.'
      : 'The best original posts of the week receive a share of the weekly rewards budget, paid at Monday\'s distribution.',
    candidatesTitle: shadow ? 'Eligible posts for the next run, including any catch-up weeks (provisional)' : 'Eligible posts for the next run, including any catch-up weeks (provisional, final at Monday 00:00 UTC)',
    candidates: shadow ? (pool.candidates ?? []).map(c => ({ rank: c.rank, item: c.item })).filter(c => c.item) : [],
    resultsTitle: previewResults ? 'Would have won last run (nothing paid)' : null,
    results: previewResults ? (pool.lastRun?.results ?? []).map(r => ({ rank: r.rank, piconeros: r.piconeros, item: r.item })).filter(r => r.item) : []
  }
}
