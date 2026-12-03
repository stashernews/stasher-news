import { useState } from 'react'
import Link from 'next/link'
import classNames from 'classnames'
import { timeSince } from '@/lib/time'
import styles from './quote-card.module.css'

// Preview of the post or comment a link post quotes. It links by path, so a
// reader stays on the origin they're browsing. `compact` is the feed size.
export default function QuoteCard ({ item, compact }) {
  const [revealedItemId, setRevealedItemId] = useState(null)
  if (!item) return null

  const kind = item.parentId ? 'comment' : 'post'
  if (item.deletedAt) {
    return (
      <div className={styles.tomb}>
        this {kind} was deleted by its author
        <span className={styles.id}>#{item.id}</span>
      </div>
    )
  }
  if (item.user?.meMute && revealedItemId !== item.id) {
    return (
      <div className={styles.tomb}>
        {kind} from a user you muted
        <button type='button' className={styles.show} onClick={() => setRevealedItemId(item.id)}>show</button>
      </div>
    )
  }

  // compact post cards show the title only; comments have no title, so they
  // always show their text
  const showText = item.excerpt && (!compact || item.parentId)
  return (
    <Link href={`/items/${item.id}`} className={classNames(styles.card, compact && styles.compact)}>
      <span className={styles.top}>
        <span className={styles.user}>@{item.user?.name}</span>
        <span suppressHydrationWarning>{timeSince(new Date(item.createdAt))}</span>
        {item.subNames?.map(name => <span key={name} className={styles.turf}>~{name}</span>)}
        <span className={styles.id}>#{item.id}</span>
      </span>
      {item.parentId
        ? item.root?.title && <span className={styles.on}>comment on: {item.root.title}</span>
        : <span className={styles.title}>{item.title}</span>}
      {showText && <span className={classNames(styles.text, item.parentId && styles.commentText)}>{item.excerpt}</span>}
      {item.quotedItem &&
        <span className={styles.nested}>quoting #{item.quotedItem.id} by @{item.quotedItem.user?.name}</span>}
    </Link>
  )
}
