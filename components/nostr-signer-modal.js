import { useEffect, useRef, useState } from 'react'
import Button from 'react-bootstrap/Button'
import { QRCodeSVG } from 'qrcode.react'
import { Form, Input, SubmitButton } from '@/components/form'
import AccordianItem from '@/components/accordian-item'
import CopyChip from '@/components/copy-chip'
import Clipboard from '@/svgs/clipboard-line.svg'
import Moon from '@/svgs/moon-fill.svg'
import { connectBunker, createNostrConnectSession } from '@/lib/nostrConnect'

export default function NostrSignerModal ({ onConnected, onClose }) {
  const [qrUri, setQrUri] = useState('')
  const [qrExpired, setQrExpired] = useState(false)
  const [qrSeed, setQrSeed] = useState(0)
  const [connecting, setConnecting] = useState(false)
  const [authUrl, setAuthUrl] = useState(null)
  const [error, setError] = useState(null)
  const mountedRef = useRef(true)
  const settledRef = useRef(false)
  const sessionRef = useRef(null)

  useEffect(() => {
    mountedRef.current = true
    settledRef.current = false
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleAuthUrl = (url) => {
    if (mountedRef.current) setAuthUrl(url)
  }

  useEffect(() => {
    if (typeof window === 'undefined') return
    let cancelled = false
    setQrExpired(false)
    setAuthUrl(null)
    setError(null)

    const session = createNostrConnectSession({
      appName: 'Stasher News',
      appUrl: window.location.origin,
      onAuthUrl: handleAuthUrl
    })
    sessionRef.current = session
    setQrUri(session.uri)

    session.waitForConnect({ timeoutMs: 180_000 })
      .then((client) => {
        if (cancelled || !mountedRef.current || settledRef.current) {
          client.close()
          return
        }
        settledRef.current = true
        sessionRef.current = null
        onConnected?.(client)
        onClose?.()
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current || settledRef.current) return
        if (/timed out/i.test(err?.message || '')) {
          setQrExpired(true)
        }
        session.close()
        if (sessionRef.current === session) sessionRef.current = null
      })

    return () => {
      cancelled = true
      if (sessionRef.current) {
        sessionRef.current.close()
        sessionRef.current = null
      }
    }
  }, [qrSeed, onConnected, onClose])

  const handleBunker = async (values) => {
    if (!values.token) {
      setError('Token or NIP-05 address is required')
      return
    }
    setConnecting(true)
    setAuthUrl(null)
    setError(null)
    try {
      const client = await connectBunker(values.token, { onAuthUrl: handleAuthUrl })
      if (!mountedRef.current || settledRef.current) {
        client.close()
        return
      }
      settledRef.current = true
      if (sessionRef.current) {
        sessionRef.current.close()
        sessionRef.current = null
      }
      onConnected?.(client)
      onClose?.()
    } catch (err) {
      if (mountedRef.current) setError(err?.message || 'Could not connect to remote signer')
    } finally {
      if (mountedRef.current) setConnecting(false)
    }
  }

  return (
    <div className='p-1 text-center'>
      <h4 className='mb-2'>Connect Nostr signer</h4>
      <div className='small text-muted mb-3'>
        Approve signing this cross-post with your mobile or remote signer.
      </div>
      {error && <div className='text-danger small mb-2'>{error}</div>}
      {authUrl && (
        <div className='mb-3'>
          <div className='small text-muted mb-2'>Confirm this connection in your remote signer:</div>
          <Button
            variant='primary'
            className='w-100'
            onClick={() => window.open(authUrl, '_blank', 'noopener,noreferrer')}
          >
            open signer
          </Button>
        </div>
      )}
      {connecting
        ? (
          <div className='d-flex align-items-center justify-content-center gap-2 text-muted py-4'>
            <Moon className='spin fill-grey flex-shrink-0' width='24' height='24' />
            <span>Connecting to remote signer...</span>
          </div>
          )
        : (
          <>
            {qrUri && !qrExpired
              ? (
                <>
                  <div className='d-inline-block p-3 bg-white rounded mb-2'>
                    <QRCodeSVG value={qrUri} size={220} />
                  </div>
                  <div className='d-flex flex-column gap-2 mt-2'>
                    <Button as='a' href={qrUri} variant='primary' className='w-100'>
                      open in signer app
                    </Button>
                    <CopyChip value={qrUri} prefix={<Clipboard height={16} width={16} />} full />
                  </div>
                </>
                )
              : qrExpired
                ? (
                  <div className='py-4 text-muted small'>
                    QR session expired.
                    <div className='mt-2'>
                      <Button size='sm' variant='outline-primary' onClick={() => setQrSeed(s => s + 1)}>
                        refresh QR code
                      </Button>
                    </div>
                  </div>
                  )
                : null}
            <div className='mt-3 text-start'>
              <AccordianItem
                header={<span className='small text-muted'>use bunker:// link or NIP-05</span>}
                body={
                  <Form initial={{ token: '' }} onSubmit={handleBunker}>
                    <Input
                      label='Connect with token or NIP-05 address'
                      name='token'
                      placeholder='bunker://... or NIP-05 address'
                      required
                    />
                    <div className='mt-2'>
                      <SubmitButton className='w-100' variant='primary'>connect signer</SubmitButton>
                    </div>
                  </Form>
                }
              />
            </div>
          </>
          )}
    </div>
  )
}
