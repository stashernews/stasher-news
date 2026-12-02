import FeedViewControl from './feed-view-control'

// Frontpage title and feed view switch.
export default function FrontpageHeader () {
  return (
    <div className='fp-head'>
      <div className='fp-row'>
        <h1 className='fp-title'>frontpage</h1>
        <FeedViewControl className='fp-view' />
      </div>
    </div>
  )
}
