import { useEffect, useRef, useState } from 'react'
import { CONTRIBUTOR_NEXT_RUN } from './contributor-client'
import { ScoringBreakdown } from './contributor-snapshots'
import styles from '@/styles/admin.module.css'

const missing = value => value ?? 'Not recorded'

// Live view of the upcoming run: the distributor's own selection, recomputed
// per request. Read-only; nothing here is paid or recorded.
export default function ContributorNextRun ({ client, revision = 0, onSelectPost, disabled }) {
  const [run, setRun] = useState(null)
  const [message, setMessage] = useState('')
  const request = useRef(0)
  useEffect(() => {
    const token = ++request.current
    setMessage('')
    client.query({ query: CONTRIBUTOR_NEXT_RUN })
      .then(({ data }) => { if (token === request.current) setRun(data.adminContributorNextRun) })
      .catch(() => { if (token === request.current) setMessage('Could not load the next run.') })
    return () => { request.current++ }
  }, [client, revision])
  return (
    <section className={styles.card}>
      <h2>Next run</h2>
      <p>Live selection for the next distribution. Nothing is paid or recorded from this view.</p>
      {message && <p role='alert'>{message}</p>}
      {!run && !message && <p>Loading the next run…</p>}
      {run && (
        <>
          <p>Mode: {run.mode} (configured {run.configuredMode}) · UTC window: {missing(run.windowStart)} to {missing(run.windowEnd)} (end exclusive) · Catch-up weeks: {missing(run.catchUpWeeks)}</p>
          <p>Checked: {missing(run.candidates)} · Eligible: {missing(run.eligible)} · Qualified: {missing(run.qualifying)} · Near misses: {missing(run.nearMisses)}</p>
          {run.warnings.map(w => <p role='alert' key={w}>{w}</p>)}
          {run.mode === 'OFF'
            ? <p>Creator rewards are off.</p>
            : (
              <>
                {run.exclusions.length > 0 && <details><summary>Exclusion counts</summary>{run.exclusions.map(e => <p key={e.reason}>{e.reason}: {e.count}</p>)}</details>}
                <div className={styles.contributorTable}>
                  <table>
                    <thead><tr><th>Rank</th><th>Post</th><th>Trusted tippers</th><th>Score</th><th>Words</th><th>Details</th></tr></thead>
                    <tbody>
                      {run.posts.map(p => <tr key={p.itemId}><td>{p.rank}</td><td>{p.available ? <a href={`/items/${p.itemId}`}>{p.title || `Post #${p.itemId}`}</a> : `Post unavailable (#${p.itemId})`}<small className={styles.contributorAuthor}>{p.authorName || `Author #${p.authorId}`} · {missing(p.turf)}</small></td><td>{missing(p.trustedTippers)}</td><td>{missing(p.score)}</td><td>{missing(p.words)}</td><td><ScoringBreakdown post={p} onSelectPost={onSelectPost} disabled={disabled} /></td></tr>)}
                    </tbody>
                  </table>
                </div>
                {!run.posts.length && <p>No qualifying posts yet.</p>}
              </>
              )}
        </>
      )}
    </section>
  )
}
