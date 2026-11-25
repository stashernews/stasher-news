import Dropdown from 'react-bootstrap/Dropdown'
import styles from './item.module.css'
import MoreIcon from '@/svgs/more-fill.svg'

export default function ActionDropdown ({ children, onToggle }) {
  if (!children) {
    return null
  }
  return (
    <Dropdown className={`pointer ${styles.dropdown}`} as='span' onToggle={onToggle}>
      <Dropdown.Toggle variant='success' as='a' aria-label='more options' onPointerDown={e => e.preventDefault()}>
        <MoreIcon aria-hidden='true' focusable='false' className='fill-grey ms-1' height={16} width={16} />
      </Dropdown.Toggle>
      <Dropdown.Menu>
        {children}
      </Dropdown.Menu>
    </Dropdown>
  )
}
