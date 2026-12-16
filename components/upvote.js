import UpArrow from '@/svgs/triangle-up.svg'
import styles from './upvote.module.css'
import ActionTooltip from './action-tooltip'
import TipModal from './tip-modal'
import { useMe } from './me'
import { useSiteSettingsContext } from './site-settings'
import { useMemo } from 'react'
import { piconerosToMXmr } from '@/lib/format'
import { DEFAULT_TIP_PICONEROS } from '@/lib/constants'
import { useShowModal } from './modal'
import { Dropdown } from 'react-bootstrap'
import classNames from 'classnames'

export function DropdownItemUpVote ({ item }) {
  const showModal = useShowModal()

  return (
    <Dropdown.Item
      onClick={() => showModal(onClose => <TipModal item={item} onClose={onClose} />)}
    >
      <span className='text-success'>tip</span>
    </Dropdown.Item>
  )
}

export const defaultTipIncludingRandom = ({ tipDefault, tipRandom, tipRandomMin, tipRandomMax } = {}, minTipPiconeros = 0) => {
  const minimum = Number(minTipPiconeros)
  const preferred = Math.max(minimum, Number(tipDefault) || DEFAULT_TIP_PICONEROS)
  if (!tipRandom || !tipRandomMin || !tipRandomMax) return preferred

  const min = Math.max(minimum, Number(tipRandomMin))
  const max = Math.max(min, Number(tipRandomMax))
  return min + Math.floor(Math.random() * (max - min + 1))
}

export default function UpVote ({ item, className, collapsed }) {
  const showModal = useShowModal()
  const { me } = useMe()
  const minTipPiconeros = useSiteSettingsContext()?.minTipPiconeros

  const disabled = useMemo(() => collapsed || item?.mine || item?.deletedAt,
    [collapsed, item?.mine, item?.deletedAt])

  const [meSats, overlayText, color] = useMemo(() => {
    const meSats = Number(me ? item?.mePiconeros : item?.meAnonPiconeros) || 0

    // what should our next tip be?
    const sats = defaultTipIncludingRandom(me?.privates, minTipPiconeros)
    let overlayTextContent
    if (me) {
      overlayTextContent = me.privates?.tipRandom ? 'random' : piconerosToMXmr(BigInt(sats))
    } else {
      overlayTextContent = 'uptip'
    }

    return [
      meSats, overlayTextContent,
      meSats ? 'var(--rt-vote-up, var(--bs-success))' : '#a5a5a5']
  }, [
    me, item?.mePiconeros, item?.meAnonPiconeros, minTipPiconeros, me?.privates?.tipDefault,
    me?.privates?.tipRandom, me?.privates?.tipRandomMin, me?.privates?.tipRandomMax])

  const handlePress = () => {
    if (!item || disabled) return
    showModal(onClose => <TipModal item={item} onClose={onClose} />)
  }

  // color-mix rather than a `${color}90` suffix: that is not a color once color
  // is a CSS variable, and the browser then discards the whole glow
  const style = useMemo(() => ({
    '--hover-fill': 'var(--rt-vote-up, var(--bs-success))',
    '--hover-filter': 'drop-shadow(0 0 6px var(--rt-vote-up, var(--bs-success)))',
    '--fill': color,
    '--filter': `drop-shadow(0 0 6px color-mix(in srgb, ${color} 56%, transparent))`
  }), [color])

  return (
    // skeletons render us without an item: keep them out of the a11y tree and tab order
    <div
      className='upvoteParent'
      onClick={handlePress}
      {...(item
        ? {
            role: 'button',
            tabIndex: 0,
            'aria-label': 'upvote',
            'aria-disabled': disabled || undefined,
            onKeyDown: (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                handlePress()
              }
            }
          }
        : {})}
    >
      <ActionTooltip notForm disable={disabled} overlayText={overlayText}>
        <div className={classNames(disabled && styles.noSelfTips, styles.upvoteWrapper)}>
          <UpArrow
            aria-hidden='true'
            focusable='false'
            width={26}
            height={26}
            className={classNames(styles.upvote,
              className,
              disabled && styles.noSelfTips,
              meSats && styles.voted)}
            style={style}
          />
        </div>
      </ActionTooltip>
    </div>
  )
}
