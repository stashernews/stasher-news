import { useId, useState } from 'react'
import Link from 'next/link'
import ActionTooltip from './action-tooltip'
import styles from './creator-reward.module.css'

// "week of Nov 9": the UTC Monday of the week the post was published
export function creatorRewardWeek (weekStart) {
  return new Date(weekStart).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

const VANE = 'M10.23 22.57 Q8.72 19.35 8.2 17.54 L8.67 18.45 Q8.67 15.66 9.54 14.77 L10.29 20.56 L10.37 14.94 Q10.62 13.3 11.5 12.43 L12.08 13.41 Q12.62 10.98 13.52 10.12 L14.12 15.81 L14.36 10.3 Q14.66 8.69 16.01 8.13 L16.48 9.05 Q17.63 7.03 19 6.49 L18.45 11.39 L19.68 6.55 Q20.69 5.43 22.09 4.9 L22.18 5.56 Q23.86 3.9 25.3 3.4 L25.19 3.92 Q27.62 2.02 29.11 1.82 L15.38 16.15Z M10.23 22.57 Q13.36 22.21 15.12 21.75 L14.26 21.76 Q16.67 20.31 17.48 19.21 L16.57 19.19 Q18.87 17.68 19.71 16.59 L14.54 18.39 L19.51 16.06 Q21.14 15.08 22 14.01 L21.07 13.98 Q23.14 12.3 23.71 11.04 L18.89 13.06 L23.61 10.58 Q24.86 9.34 25.45 8.08 L24.76 8.22 Q26.59 6.38 27.19 5.13 L26.64 5.36 Q28.94 2.91 29.11 1.82 L15.38 16.15Z'

// Gold plume quill. The gradient stops come from CSS so each theme gets its own gold.
// With `sheen` set, a light band sweeps across the feathers; a new `sheen`
// value remounts the band, which restarts its animation.
export function CreatorQuill ({ size = 14, className, title, sheen }) {
  const id = useId()
  const gold = `url(#${id})`
  return (
    <svg
      width={size} height={size} viewBox='0 0 32 32' className={className}
      role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true}
    >
      <defs>
        <linearGradient id={id} x1='0' y1='0' x2='0' y2='1'>
          <stop offset='0' className={styles.stopTop} />
          <stop offset='0.45' className={styles.stopMid} />
          <stop offset='1' className={styles.stopBottom} />
        </linearGradient>
        {sheen != null &&
          <>
            <linearGradient id={`${id}s`} x1='0' y1='0' x2='1' y2='0'>
              <stop offset='0' stopColor='#FFF8DC' stopOpacity='0' />
              <stop offset='0.5' stopColor='#FFF8DC' stopOpacity='0.9' />
              <stop offset='1' stopColor='#FFF8DC' stopOpacity='0' />
            </linearGradient>
            <clipPath id={`${id}c`}><path d={VANE} /></clipPath>
          </>}
      </defs>
      <path d='M10.17 22.65Q8.99 21.73 9.01 20.06 M9.51 23.53Q8.7 22.86 8.69 21.71 M10.05 22.81Q11.23 23.49 12.74 22.99 M9.39 23.69Q10.2 24.12 11.17 23.81' fill='none' stroke={gold} strokeWidth='0.6' strokeLinecap='round' />
      <path d={VANE} fill={gold} />
      <path d='M11.28 20.64L11.18 15.9 M13.34 18.07L13.29 13.15 M15.63 15.32L15.66 10.46 M17.81 12.83L17.91 8.01 M20.23 10.17L20.42 6.52 M22.53 7.76L22.78 5.23 M24.88 5.39L25.17 4.03 M12.54 20.17L15.92 19.19 M15.14 16.97L18.58 16.04 M17.47 14.25L20.96 13.35 M19.68 11.79L22.76 11 M22.33 8.95L24.49 8.36 M24.67 6.57L25.95 6.13' fill='none' stroke='#FFF3C4' strokeOpacity='0.5' strokeWidth='0.4' strokeLinecap='round' />
      <path d='M5.87 28.61 L8.15 25.38 L9.67 23.31 L11.24 21.26 L12.83 19.24 L14.47 17.24 L16.14 15.26 L17.84 13.31 L19.58 11.38 L21.36 9.48 L23.17 7.6 L25.01 5.74 L26.9 3.91 L28.59 2.31' fill='none' stroke='#FFF3C4' strokeOpacity='0.9' strokeWidth='0.75' strokeLinecap='round' />
      <path d='M7.76 24.86L4.87 30.1L8.79 25.56Z' className={styles.nib} />
      {sheen != null &&
        <g clipPath={`url(#${id}c)`}>
          <rect
            key={sheen} x='-20' y='0' width='20' height='32' fill={`url(#${id}s)`}
            className={sheen ? `${styles.quillSheen} ${styles.replay}` : styles.quillSheen}
          />
        </g>}
    </svg>
  )
}

// After a post title: the quill, with the week it won on hover.
export function CreatorRewardIcon ({ reward }) {
  if (!reward) return null
  const text = `creator reward · week of ${creatorRewardWeek(reward.weekStart)}`
  return (
    <span className={styles.icon}>
      <ActionTooltip notForm overlayText={text}>
        <CreatorQuill size={14} title={text} />
      </ActionTooltip>
    </span>
  )
}

// Post page: the reward line under the item info. The shimmer plays once on
// load and again on each hover: remounting the sheen restarts its animation.
export function CreatorRewardLabel ({ reward }) {
  const [sheen, setSheen] = useState(0)
  if (!reward) return null
  return (
    <div className={styles.label} onMouseEnter={() => setSheen(n => n + 1)}>
      <CreatorQuill size={18} />
      <span><b>Creator reward</b> · week of {creatorRewardWeek(reward.weekStart)} · #{reward.rank}</span>
      <Link href='/faq#how-do-creator-rewards-work' className={styles.how}>how it works</Link>
      <span key={sheen} className={sheen ? `${styles.sheen} ${styles.replay}` : styles.sheen} aria-hidden />
    </div>
  )
}

// Profile: beside the best-flame showcase, with the same load and hover shimmer.
export function CreatorRewardShowcase ({ user }) {
  const [sheen, setSheen] = useState(0)
  const count = user.optional.creatorRewards
  if (!count) return null
  return (
    <Link
      href={`/${user.name}/rewarded`} className={styles.showcase} title='creator rewards'
      onMouseEnter={() => setSheen(n => n + 1)}
    >
      <CreatorQuill size={56} className={styles.glow} sheen={sheen} />
      <small className='text-muted'>
        <b className='text-reset'>{count}</b> {count === 1 ? 'reward' : 'rewards'}
      </small>
    </Link>
  )
}
