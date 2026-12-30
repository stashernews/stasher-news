import { useEffect, useState } from 'react'
import { gql } from '@apollo/client'
import { useLazyQuery } from '@apollo/client/react'
import Alert from 'react-bootstrap/Alert'
import Badge from 'react-bootstrap/Badge'
import Button from 'react-bootstrap/Button'
import FormControl from 'react-bootstrap/FormControl'
import InputGroup from 'react-bootstrap/InputGroup'
import Nav from 'react-bootstrap/Nav'
import { useFormikContext } from 'formik'
import Moon from '@/svgs/moon-fill.svg'
import { useMe } from './me'
import { useSiteSettings } from './site-settings'
import { useShowModal } from './modal'
import { timeSince } from '@/lib/time'

const MY_NOSTR_NOTES = gql`
  query MyNostrNotes($limit: Int) {
    myNostrNotes(limit: $limit) {
      noteId
      kind
      pubkey
      isMine
      createdAt
      title
      text
      url
    }
  }
`

const NOSTR_NOTE = gql`
  query NostrNote($reference: String!) {
    nostrNote(reference: $reference) {
      noteId
      kind
      pubkey
      isMine
      createdAt
      title
      text
      url
    }
  }
`

function NoteRow ({ note, onPick }) {
  return (
    <div className='border rounded p-2 mb-2 d-flex flex-column gap-1'>
      <div className='d-flex justify-content-between align-items-center gap-2'>
        <strong className='text-truncate small'>{note.title || (note.kind === 30023 ? 'Untitled article' : 'Nostr note')}</strong>
        <span className='text-muted small flex-shrink-0'>
          {note.kind === 30023 ? 'article' : 'note'} · {timeSince(new Date(note.createdAt))}
        </span>
      </div>
      {note.text && (
        <div className='text-muted small' style={{ maxHeight: '48px', overflow: 'hidden', whiteSpace: 'pre-wrap' }}>
          {note.text.slice(0, 200)}
        </div>
      )}
      <div className='d-flex justify-content-between align-items-center mt-1'>
        <small className='text-muted'>
          {note.isMine ? 'your note (links back automatically)' : 'another user’s note (content only)'}
        </small>
        <Button size='sm' variant='outline-primary' onClick={() => onPick(note)}>
          import
        </Button>
      </div>
    </div>
  )
}

function NostrNoteImportModal ({ onImport, hasExistingWork, onClose }) {
  const [tab, setTab] = useState('recent')
  const [reference, setReference] = useState('')
  const [lookupError, setLookupError] = useState(null)
  const [foundNote, setFoundNote] = useState(null)
  const [pendingNote, setPendingNote] = useState(null)

  const [loadRecent, { data: recentData, loading: recentLoading, error: recentError, called: recentCalled }] = useLazyQuery(MY_NOSTR_NOTES, {
    fetchPolicy: 'network-only'
  })
  const [lookupNote, { loading: lookupLoading }] = useLazyQuery(NOSTR_NOTE, {
    fetchPolicy: 'network-only'
  })

  useEffect(() => {
    if (!recentCalled && tab === 'recent' && !recentLoading) {
      loadRecent({ variables: { limit: 15 } }).catch(() => {})
    }
  }, [recentCalled, tab, recentLoading, loadRecent])

  const commitImport = (note) => {
    onImport?.(note)
    setPendingNote(null)
    onClose?.()
  }

  const pick = (note) => {
    if (hasExistingWork?.()) {
      setPendingNote(note)
      return
    }
    commitImport(note)
  }

  const handleLookup = async (e) => {
    e.preventDefault()
    setLookupError(null)
    setFoundNote(null)
    setPendingNote(null)
    if (!reference.trim()) return
    try {
      const { data, error } = await lookupNote({ variables: { reference: reference.trim() } })
      if (error) {
        setLookupError(error.message || 'Could not load note')
      } else if (!data?.nostrNote) {
        setLookupError('No note found on relays for that link or ID')
      } else {
        setFoundNote(data.nostrNote)
      }
    } catch (err) {
      setLookupError(err?.message || 'Could not load note')
    }
  }

  const recentNotes = recentData?.myNostrNotes || []

  return (
    <div className='p-1'>
      <h4 className='mb-3'>Import from Nostr</h4>
      <Nav
        variant='tabs'
        activeKey={tab}
        onSelect={k => {
          setPendingNote(null)
          setTab(k || 'recent')
        }}
        className='mb-3'
      >
        <Nav.Item>
          <Nav.Link eventKey='recent'>your recent notes</Nav.Link>
        </Nav.Item>
        <Nav.Item>
          <Nav.Link eventKey='paste'>paste note link</Nav.Link>
        </Nav.Item>
      </Nav>

      {pendingNote && (
        <Alert variant='warning' className='py-2 px-3 small'>
          <div className='mb-2'>
            Importing this note will replace your current editor content and detach any open draft.
          </div>
          <div className='d-flex gap-2'>
            <Button size='sm' variant='warning' onClick={() => commitImport(pendingNote)}>
              Replace &amp; import
            </Button>
            <Button size='sm' variant='outline-secondary' onClick={() => setPendingNote(null)}>
              Cancel
            </Button>
          </div>
        </Alert>
      )}

      {tab === 'recent' && (
        <div>
          {recentLoading && (
            <div className='d-flex align-items-center gap-2 text-muted py-3'>
              <Moon className='spin fill-grey flex-shrink-0' width='20' height='20' />
              <span>Loading recent notes from relays...</span>
            </div>
          )}
          {!recentLoading && recentError && (
            <div className='text-danger small py-2'>
              Could not load your Nostr notes.
              <Button size='sm' variant='link' onClick={() => loadRecent({ variables: { limit: 15 } }).catch(() => {})}>retry</Button>
            </div>
          )}
          {!recentLoading && !recentError && recentNotes.length === 0 && (
            <div className='text-muted small py-2'>No recent top-level notes or articles found on relays.</div>
          )}
          {!recentLoading && !recentError && recentNotes.map(note => (
            <NoteRow key={note.noteId} note={note} onPick={pick} />
          ))}
        </div>
      )}

      {tab === 'paste' && (
        <div>
          <form onSubmit={handleLookup} className='mb-3'>
            <InputGroup size='sm'>
              <FormControl
                value={reference}
                onChange={e => setReference(e.target.value)}
                placeholder='note1..., nevent1..., naddr1..., or njump.me link'
              />
              <Button type='submit' variant='primary' disabled={lookupLoading || !reference.trim()}>
                {lookupLoading ? 'loading...' : 'load'}
              </Button>
            </InputGroup>
          </form>
          {lookupError && <div className='text-danger small mb-2'>{lookupError}</div>}
          {foundNote && <NoteRow note={foundNote} onPick={pick} />}
        </div>
      )}
    </div>
  )
}

export default function NostrNoteImport ({ amaPost, hasExistingWork, onImport }) {
  const { me } = useMe()
  const siteSettings = useSiteSettings()
  const showModal = useShowModal()

  const hasLinkedNostr = Boolean(
    me?.privates?.authMethods?.nostr || me?.privates?.nostrPubkey
  )
  if (!me || !siteSettings?.nostrEnabled || !hasLinkedNostr || amaPost) {
    return null
  }

  return (
    <Button
      type='button'
      size='sm'
      variant='link'
      className='p-0 text-muted'
      onClick={() => showModal(onClose => <NostrNoteImportModal onImport={onImport} hasExistingWork={hasExistingWork} onClose={onClose} />)}
    >
      import from nostr
    </Button>
  )
}

export function ImportedNostrNoteChip () {
  const formik = useFormikContext()
  const noteId = formik?.values?.importedNoteId
  if (!noteId) return null

  return (
    <div className='mb-2 d-flex align-items-center gap-2'>
      <Badge bg='secondary' className='fw-normal'>
        linked to nostr note: {noteId.slice(0, 14)}...
      </Badge>
      <Button
        type='button'
        variant='link'
        size='sm'
        className='p-0 text-muted'
        onClick={() => formik.setFieldValue('importedNoteId', '')}
      >
        clear
      </Button>
    </div>
  )
}
