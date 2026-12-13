import ActionTooltip from './action-tooltip'

export default function ToggleAction ({ on, label, Icon, onClick, className = '' }) {
  const text = `${on ? 'disable' : 'enable'} ${label}`
  return (
    <ActionTooltip notForm overlayText={text}>
      <button
        type='button' role='switch' aria-checked={on} aria-label={text}
        onClick={onClick}
        className={`d-inline-flex align-items-center align-middle bg-transparent border-0 p-0 ${className}`}
      >
        <Icon width={20} height={20} className='fill-grey theme' suppressHydrationWarning />
      </button>
    </ActionTooltip>
  )
}
