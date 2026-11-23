import { useQuery } from '@apollo/client/react'
import { ItemsSkeleton, ListItem } from './items'
import MoreFooter from './more-footer'
import styles from './creator-reward.module.css'

const DAY_MS = 24 * 60 * 60 * 1000

function utcDate (date, opts) {
  return new Date(date).toLocaleDateString('en-US', { timeZone: 'UTC', ...opts })
}

// "Week of Nov 9 – 15 · awarded Mon, Nov 23": the run's scoring window, which
// ends the day before windowEnd; a catch-up run's window spans several weeks
function runHeading ({ windowStart, windowEnd, awardedAt }) {
  const start = new Date(windowStart)
  const last = new Date(new Date(windowEnd).getTime() - DAY_MS)
  const end = start.getUTCMonth() === last.getUTCMonth()
    ? utcDate(last, { day: 'numeric' })
    : utcDate(last, { month: 'short', day: 'numeric' })
  const oneWeek = new Date(windowEnd) - start <= 7 * DAY_MS
  return {
    title: `${oneWeek ? 'Week of' : 'Posts from'} ${utcDate(start, { month: 'short', day: 'numeric' })} – ${end}`,
    awarded: `awarded ${utcDate(awardedAt, { weekday: 'short', month: 'short', day: 'numeric' })}`
  }
}

// Paid creator-reward winners grouped by run, newest first.
// MoreFooter shows the skeleton while a page loads; the skeleton needs a footer.
const Skeleton = () => <ItemsSkeleton Footer={MoreFooter} />

export default function CreatorRewardList ({ query, variables, ssrData }) {
  const { data, fetchMore } = useQuery(query, { variables })
  const dat = data || ssrData
  if (!dat) return <Skeleton />

  const { cursor, wins } = dat.creatorRewards
  const weeks = []
  // a post this viewer may not see drops out; its run goes with it when empty
  for (const win of wins.filter(w => w.item)) {
    const last = weeks[weeks.length - 1]
    if (last?.awardedAt === win.awardedAt) last.wins.push(win)
    else weeks.push({ awardedAt: win.awardedAt, windowStart: win.windowStart, windowEnd: win.windowEnd, wins: [win] })
  }

  return (
    <>
      {weeks.map(w => {
        const { title, awarded } = runHeading(w)
        return (
          <section key={w.awardedAt} className='mt-3'>
            <h2 className={styles.weekHeading}>
              {title} <small className='text-muted fw-normal'>{awarded}</small>
            </h2>
            {w.wins.map(win => (
              <div key={win.item.id} className={styles.winRow}>
                <div className={styles.winRank}>#{win.rank}</div>
                <div className='flex-grow-1 min-w-0'>
                  <ListItem item={win.item} />
                </div>
              </div>
            ))}
          </section>
        )
      })}
      <MoreFooter
        cursor={cursor} fetchMore={fetchMore} count={wins.length}
        Skeleton={Skeleton} noMoreText='NO MORE' emptyText='NO WINNERS YET'
      />
    </>
  )
}
