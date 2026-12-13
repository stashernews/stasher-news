import FeedViewControl from './feed-view-control'
import DarkModeToggle from './dark-mode-toggle'

// Frontpage title and feed controls.
export default function FrontpageHeader () {
  return (
    <div className='fp-head'>
      <div className='fp-row'>
        <h1 className='fp-title'>frontpage</h1>
        <div className='fp-view d-inline-flex align-items-center gap-2'>
          <FeedViewControl />
          <DarkModeToggle />
        </div>
      </div>
    </div>
  )
}
