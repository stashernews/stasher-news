import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import Button from 'react-bootstrap/Button'
import Nav from 'react-bootstrap/Nav'
import Alert from 'react-bootstrap/Alert'
import { useMutation, useQuery } from '@apollo/client/react'
import { AMA, AMA_ANSWERS, AMAS, TOGGLE_AMA_REMINDER } from '@/fragments/ama'
import { AMA_TURF } from '@/lib/constants'
import { useMe } from './me'
import { useToast } from './toast'
import Comment from './comment'
import { CommentsSkeleton } from './comments'
import { useCommentsNavigatorContext } from './use-comments-navigator'
import { amaAt, amaWindow, durationText, useAmaTimeZone } from '@/lib/ama/copy'
import styles from './ama.module.css'

const AMA_STATUS_TEXT = {
  WAITING: 'upcoming',
  OPEN: 'questions open',
  LIVE: 'live now',
  ENDED: 'ended'
}

const hostList = ama => ama.hosts.map(h => <Link key={h.id} href={`/${h.name}`}>@{h.name}</Link>)
  .flatMap((link, i) => i ? [', ', link] : [link])

// Whether the viewer, as a host, still replies free in the thread. Decided
// in the browser after the page loads, so the server render never disagrees,
// and turned off when the free time ends.
export function useAmaHostFree (ama) {
  const [free, setFree] = useState(false)
  useEffect(() => {
    const left = ama?.meIsHost ? new Date(ama.freeUntil).getTime() - Date.now() : 0
    setFree(left > 0)
    if (left <= 0) return
    const timer = setTimeout(() => setFree(false), Math.min(left, 2 ** 31 - 1))
    return () => clearTimeout(timer)
  }, [ama?.meIsHost, ama?.freeUntil])
  return free
}

function AmaRemindButton ({ ama, size = 'sm' }) {
  const { me } = useMe()
  const toaster = useToast()
  const [toggle, { loading }] = useMutation(TOGGLE_AMA_REMINDER)
  if (!me || ama.meIsHost || (ama.status !== 'WAITING' && ama.status !== 'OPEN')) return null
  return (
    <Button
      size={size} variant={ama.meReminded ? 'grey-medium' : 'outline-success'} disabled={loading}
      onClick={async () => {
        try {
          await toggle({ variables: { amaId: ama.id } })
        } catch (error) {
          toaster.danger(error.message)
        }
      }}
    >
      {ama.meReminded ? 'reminder set' : 'remind me'}
    </Button>
  )
}

// The status bar above an official AMA thread.
export function AmaStatusBar ({ ama }) {
  const hostFree = useAmaHostFree(ama)
  const tz = useAmaTimeZone()
  if (!ama) return null
  return (
    <div className={styles.bar}>
      <div className='d-flex flex-wrap align-items-center gap-2'>
        <span className={styles.tag}>official AMA · Stasher News</span>
        <span className={styles[ama.status] ?? styles.status}>{AMA_STATUS_TEXT[ama.status]}</span>
        <small className='text-muted'>{amaWindow(ama, tz)}</small>
        <span className='ms-auto'><AmaRemindButton ama={ama} /></span>
      </div>
      <small className='d-block text-muted mt-1'>
        with {hostList(ama)}
        {ama.proofUrl && <> · <a href={ama.proofUrl} target='_blank' rel='noreferrer nofollow'>announcement</a></>}
        {ama.itemId && <> · {ama.answered} of {ama.questions} questions answered</>}
      </small>
      {hostFree && (
        <small className='d-block text-success mt-1'>
          you're a host: your post and your replies here are free until {amaAt(ama.freeUntil, tz)}
        </small>
      )}
    </div>
  )
}

// A host opens a live or upcoming AMA on the unanswered questions; everyone
// else, and everyone once it has ended, on all questions.
function defaultView (ama) {
  return ama.meIsHost && ama.status !== 'ENDED' ? 'unanswered' : 'all'
}

export function useAmaView (ama) {
  const router = useRouter()
  if (router.query.view) return router.query.view
  if (router.query.filter === 'UNANSWERED') return 'unanswered'
  // a link to one comment shows the whole thread
  if (router.query.commentId) return 'all'
  return defaultView(ama)
}

// All questions / Unanswered / Answers only. The choice lives in the url so
// the comments query follows it.
export function AmaViewTabs ({ item }) {
  const router = useRouter()
  const view = useAmaView(item.ama)

  const go = (next, { replace = false } = {}) => {
    const { commentsViewedAt, commentId, nodata, filter, view: _view, id, ...rest } = router.query
    const query = { ...rest, view: next }
    if (next === 'unanswered') {
      query.filter = 'UNANSWERED'
      if (item.ama.meIsHost && !rest.sort) query.sort = 'new'
    }
    const method = replace ? router.replace : router.push
    method({ pathname: router.pathname, query: { ...query, id } }, { pathname: `/items/${item.id}`, query }, { scroll: false })
  }

  // the url carries the default, so the comments query follows it (a host's
  // unanswered view is sorted new)
  useEffect(() => {
    if (router.query.view || router.query.filter || router.query.commentId) return
    const preferred = defaultView(item.ama)
    if (preferred !== 'all') go(preferred, { replace: true })
  }, [item.id])

  return (
    <Nav className={styles.tabs} activeKey={view}>
      {[['all', 'all questions'], ['unanswered', 'unanswered'], ['answers', 'answers only']].map(([key, label]) => (
        <Nav.Item key={key}>
          <Nav.Link eventKey={key} onClick={() => go(key)}>{label}</Nav.Link>
        </Nav.Item>
      ))}
    </Nav>
  )
}

// Each answered question with the hosts' replies under it, in time order.
export function AmaAnswers ({ item }) {
  const { navigator } = useCommentsNavigatorContext()
  const { data } = useQuery(AMA_ANSWERS, {
    variables: { itemId: item.id },
    fetchPolicy: 'cache-and-network',
    pollInterval: item.ama?.status === 'LIVE' ? 30000 : 0
  })
  // the server render has no answers yet either, so both show the skeleton
  if (!data) return <CommentsSkeleton />
  const answers = data.amaAnswers
  if (!answers.length) return <p className='text-muted px-3 py-2'>no answers yet</p>
  return (
    <div>
      {answers.map(({ question, answers }) => (
        <div key={question.id} className={styles.qa}>
          <Comment depth={1} item={question} noComments navigator={navigator} />
          <div className={styles.answers}>
            {answers.map(answer => <Comment key={answer.id} depth={2} item={answer} noComments navigator={navigator} />)}
          </div>
        </div>
      ))}
    </div>
  )
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

const amaPostHref = ama => `/~${AMA_TURF}/post?type=discussion&amaId=${ama.id}`

// On the normal ~ama post form: points a host with an AMA waiting for its
// post to the free AMA post form.
export function AmaHostPostHint () {
  const { me } = useMe()
  const { data } = useQuery(AMAS, { variables: { when: 'UPCOMING' }, skip: !me, fetchPolicy: 'cache-and-network' })
  // rendered in the browser only (no data in the server render), so the clock is safe here
  const waiting = (data?.amas ?? []).filter(ama => ama.meIsHost && ama.status === 'WAITING' && inPostWindow(ama))
  if (!waiting.length) return null
  return (
    <Alert variant='info'>
      {waiting.map(ama => (
        <div key={ama.id}>
          Posting your AMA, <b>{ama.title}</b>? <Link href={amaPostHref(ama)}>Use the AMA post form</Link>: it's free and links the post to your AMA.
        </div>
      ))}
    </Alert>
  )
}

// Whether a time has been reached, decided in the browser after load and
// updated when it comes.
function useTimeReached (at) {
  const [reached, setReached] = useState(false)
  useEffect(() => {
    const left = new Date(at).getTime() - Date.now()
    setReached(left <= 0)
    if (left <= 0) return
    const timer = setTimeout(() => setReached(true), Math.min(left, 2 ** 31 - 1))
    return () => clearTimeout(timer)
  }, [at])
  return reached
}

// Whether the viewer can post this AMA's thread now.
function useCanPostAma (ama) {
  const opened = useTimeReached(ama.postOpensAt)
  const closed = useTimeReached(ama.postClosesAt)
  return ama.meIsHost && ama.status === 'WAITING' && opened && !closed
}

const inPostWindow = ama => Date.now() >= new Date(ama.postOpensAt).getTime() && Date.now() < new Date(ama.postClosesAt).getTime()

function EventRow ({ ama }) {
  const canPost = useCanPostAma(ama)
  const tz = useAmaTimeZone()
  const href = ama.itemId ? `/items/${ama.itemId}` : null
  const title = ama.item?.title ?? ama.title
  return (
    <div className={styles.event}>
      <div className='d-flex flex-wrap align-items-center gap-2'>
        {href ? <Link href={href} className='fw-bold text-reset'>{title}</Link> : <span className='fw-bold'>{title}</span>}
        <span className={styles[ama.status] ?? styles.status}>{ama.status === 'WAITING' ? 'upcoming' : AMA_STATUS_TEXT[ama.status]}</span>
        {(ama.status === 'WAITING' || ama.status === 'OPEN') && <span className='ms-auto'><AmaRemindButton ama={ama} /></span>}
        {canPost &&
          <Link href={amaPostHref(ama)} className='ms-auto btn btn-sm btn-primary'>write your AMA post</Link>}
      </div>
      <small className='text-muted'>
        with {hostList(ama)} · {amaWindow(ama, tz)}
        {ama.itemId && <> · {ama.status === 'ENDED' ? plural(ama.answered, 'answer') : plural(ama.questions, 'question')}</>}
      </small>
    </div>
  )
}

// Live and upcoming official AMAs, above the ~ama post feeds. Past AMAs are
// in the feed itself.
export function AmaEvents () {
  const live = useQuery(AMAS, { variables: { when: 'LIVE' }, fetchPolicy: 'cache-and-network' })
  const upcoming = useQuery(AMAS, { variables: { when: 'UPCOMING' }, fetchPolicy: 'cache-and-network' })
  const rows = q => q.data?.amas ?? []
  if (!rows(live).length && !rows(upcoming).length) return null
  return (
    <div className={styles.events}>
      {rows(live).length > 0 && (
        <section>
          <h6 className={styles.heading}>live now</h6>
          {rows(live).map(ama => <EventRow key={ama.id} ama={ama} />)}
        </section>
      )}
      {rows(upcoming).length > 0 && (
        <section>
          <h6 className={styles.heading}>upcoming</h6>
          {rows(upcoming).map(ama => <EventRow key={ama.id} ama={ama} />)}
        </section>
      )}
      <h6 className={`${styles.heading} mt-3 mb-0`}>posts in ~{AMA_TURF}</h6>
    </div>
  )
}

// Above the post form opened from a host's invite.
export function AmaPostNotice ({ amaId }) {
  const { data } = useQuery(AMA, { variables: { id: amaId } })
  const tz = useAmaTimeZone()
  // the server render has no AMA yet either
  if (!data) return null
  const ama = data.ama
  if (ama?.meIsHost && !ama.itemId && ama.status === 'WAITING' && Date.now() < new Date(ama.postOpensAt).getTime()) {
    return (
      <Alert variant='warning'>
        You can post your AMA, <b>{ama.title}</b>, from {amaAt(ama.postOpensAt, tz)}: 15 minutes before it starts.
      </Alert>
    )
  }
  if (!ama?.meIsHost || ama.itemId || ama.status === 'ENDED') {
    return <Alert variant='warning'>This AMA isn't taking a post from you, so this form can't post it. <Link href={`/~${AMA_TURF}/post`}>Write a normal post</Link> instead.</Alert>
  }
  const late = Date.now() >= new Date(ama.startsAt).getTime()
  return (
    <Alert variant='success'>
      This is the post for your AMA, <b>{ama.title}</b>.{' '}
      {late
        ? <>The scheduled start has passed, so your AMA starts when you post and runs for {durationText(ama.startsAt, ama.endsAt)}. It's free, and so are your replies in it until {durationText(ama.endsAt, ama.freeUntil)} after it ends.</>
        : <>It's live {amaWindow(ama, tz)}, and questions open as soon as you post. It's free, and so are your replies in it until {amaAt(ama.freeUntil, tz)}.</>}
    </Alert>
  )
}
