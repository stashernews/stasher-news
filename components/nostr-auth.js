import { useState, useCallback, useEffect, useRef } from 'react'
import { gql } from '@apollo/client'
import { useMutation } from '@apollo/client/react'
import { signIn } from 'next-auth/react'
import Col from 'react-bootstrap/Col'
import Row from 'react-bootstrap/Row'
import { useRouter } from 'next/router'
import { QRCodeSVG } from 'qrcode.react'
import AccordianItem from './accordian-item'
import BackIcon from '@/svgs/arrow-left-line.svg'
import {
  clearNip46Session,
  connectBunker,
  createNostrConnectSession,
  saveNip46Session
} from '@/lib/nostrConnect'
import { useToast } from '@/components/toast'
import { authErrorMessage, authErrorText } from './auth-error-message'
import { Button, Container } from 'react-bootstrap'
import { Form, Input, SubmitButton } from '@/components/form'
import CopyChip from '@/components/copy-chip'
import Clipboard from '@/svgs/clipboard-line.svg'
import Moon from '@/svgs/moon-fill.svg'
import styles from './lightning-auth.module.css'

const sanitizeURL = (s) => {
  try {
    const url = new URL(s)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('invalid protocol')
    return url.href
  } catch {
    return null
  }
}

function NostrError ({ message }) {
  return (
    <>
      <h4 className='fw-bold text-danger pb-1'>error</h4>
      <div className='text-muted pb-3 small'>{message}</div>
    </>
  )
}

export function NostrAuth ({ text, callbackUrl, multiAuth, signin, onSignedEvent }) {
  const [status, setStatus] = useState({
    msg: '',
    error: false,
    loading: false,
    title: undefined,
    button: undefined
  })
  const [hasExtension, setHasExtension] = useState(false)
  const [qrUri, setQrUri] = useState('')
  const [qrExpired, setQrExpired] = useState(false)
  const [qrSeed, setQrSeed] = useState(0)
  const [suggestion, setSuggestion] = useState(null)
  const suggestionTimeout = useRef(null)
  const qrSessionRef = useRef(null)
  const mountedRef = useRef(true)
  const activeFlowRef = useRef(false)
  const toaster = useToast()

  const [createAuth] = useMutation(gql`
    mutation createAuth {
      createAuth {
        k1
      }
    }`, {
    fetchPolicy: 'no-cache'
  })

  const clearSuggestionTimer = useCallback(() => {
    if (suggestionTimeout.current) {
      clearTimeout(suggestionTimeout.current)
      suggestionTimeout.current = null
    }
  }, [])

  const setSuggestionWithTimer = useCallback((msg) => {
    clearSuggestionTimer()
    suggestionTimeout.current = setTimeout(() => {
      if (mountedRef.current) setSuggestion(msg)
    }, 10_000)
  }, [clearSuggestionTimer])

  const setError = useCallback((e) => {
    if (!mountedRef.current) return
    const toastMsg = e?.authErrorCode
      ? authErrorText(e.authErrorCode)
      : (e?.message || e?.toString?.() || 'Nostr authentication failed')
    const msg = e?.authErrorCode
      ? authErrorMessage(e.authErrorCode, signin)
      : toastMsg
    console.error(e)
    toaster.danger(toastMsg)
    setStatus({
      msg,
      error: true,
      loading: false
    })
  }, [toaster, signin])

  const challengeResolver = useCallback((challenge) => {
    if (!mountedRef.current) return
    const challengeUrl = sanitizeURL(challenge)
    if (challengeUrl) {
      setStatus({
        title: 'Waiting for confirmation',
        msg: 'Please confirm this action on your remote signer',
        error: false,
        loading: true,
        button: {
          label: 'open signer',
          action: () => {
            window.open(challengeUrl, '_blank', 'noopener,noreferrer')
          }
        }
      })
    } else {
      setStatus({
        title: 'Waiting for confirmation',
        msg: challenge,
        error: false,
        loading: true
      })
    }
  }, [])

  const finishWithSignedEvent = useCallback(async (signedEvent) => {
    const payload = JSON.stringify(signedEvent)
    if (onSignedEvent) {
      await onSignedEvent(payload)
      return
    }
    const result = await signIn('nostr', {
      event: payload,
      callbackUrl,
      multiAuth,
      redirect: false
    })
    if (!result) return
    if (result.error) {
      const err = new Error(result.error)
      err.authErrorCode = result.error
      throw err
    }
    if (!result.ok) {
      throw new Error('Nostr authentication failed')
    }
    if (!mountedRef.current) return
    window.location.assign(result.url ?? callbackUrl ?? '/')
  }, [onSignedEvent, callbackUrl, multiAuth])

  const buildAuthEvent = useCallback((k1) => ({
    kind: 27235,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['challenge', k1],
      ['u', typeof window !== 'undefined' ? window.location.origin : process.env.NEXT_PUBLIC_URL],
      ['method', 'GET']
    ],
    content: 'Stasher News Authentication'
  }), [])

  const completeWithNip46Client = useCallback(async (client) => {
    setStatus({ msg: 'Requesting approval to sign in', error: false, loading: true })
    const { data, error } = await createAuth()
    if (!mountedRef.current) return
    if (error) throw error
    const k1 = data?.createAuth?.k1
    if (!k1) throw new Error('Error generating challenge')

    const signedEvent = await client.signEvent(buildAuthEvent(k1))
    if (!mountedRef.current) return
    const session = client.toSession(signedEvent.pubkey)

    setStatus({ msg: onSignedEvent ? 'Linking Nostr key' : 'Signing in', error: false, loading: true })
    if (onSignedEvent) {
      await finishWithSignedEvent(signedEvent)
      saveNip46Session(session)
    } else {
      saveNip46Session(session)
      try {
        await finishWithSignedEvent(signedEvent)
      } catch (err) {
        clearNip46Session()
        throw err
      }
    }
  }, [createAuth, buildAuthEvent, finishWithSignedEvent, onSignedEvent])

  useEffect(() => {
    mountedRef.current = true
    setHasExtension(typeof window !== 'undefined' && Boolean(window.nostr))
    return () => {
      mountedRef.current = false
      clearSuggestionTimer()
      if (qrSessionRef.current) {
        qrSessionRef.current.close()
        qrSessionRef.current = null
      }
    }
  }, [clearSuggestionTimer])

  // Start a fresh client-initiated nostrconnect:// session for QR and mobile deep-links
  useEffect(() => {
    if (typeof window === 'undefined') return
    let cancelled = false
    setQrExpired(false)

    const session = createNostrConnectSession({
      appName: 'Stasher News',
      appUrl: window.location.origin,
      onAuthUrl: challengeResolver
    })
    qrSessionRef.current = session
    setQrUri(session.uri)

    session.waitForConnect({ timeoutMs: 180_000 })
      .then(async (client) => {
        if (cancelled || activeFlowRef.current) {
          client.close()
          return
        }
        activeFlowRef.current = true
        try {
          await completeWithNip46Client(client)
        } catch (e) {
          if (!cancelled) {
            setError(e)
            setQrSeed(s => s + 1)
          }
        } finally {
          activeFlowRef.current = false
          client.close()
          if (qrSessionRef.current === session) qrSessionRef.current = null
        }
      })
      .catch((err) => {
        if (cancelled || activeFlowRef.current) return
        if (/timed out/i.test(err?.message || '')) {
          setQrExpired(true)
        }
        session.close()
        if (qrSessionRef.current === session) qrSessionRef.current = null
      })

    return () => {
      cancelled = true
      session.close()
      if (qrSessionRef.current === session) qrSessionRef.current = null
    }
  }, [qrSeed, challengeResolver, completeWithNip46Client, setError])

  const authWithExtension = useCallback(async () => {
    if (activeFlowRef.current) return
    if (typeof window === 'undefined' || !window.nostr) {
      setError(new Error('No Nostr browser extension found'))
      return
    }
    activeFlowRef.current = true
    setSuggestion(null)
    setStatus({ msg: 'Waiting for browser extension', error: false, loading: true })

    try {
      const { data, error } = await createAuth()
      if (!mountedRef.current) return
      if (error) throw error
      const k1 = data?.createAuth?.k1
      if (!k1) throw new Error('Error generating challenge')

      const signedEvent = await window.nostr.signEvent(buildAuthEvent(k1))
      if (!mountedRef.current) return
      setStatus({ msg: onSignedEvent ? 'Linking Nostr key' : 'Signing in', error: false, loading: true })
      await finishWithSignedEvent(signedEvent)
    } catch (e) {
      setError(e)
    } finally {
      activeFlowRef.current = false
      clearSuggestionTimer()
    }
  }, [createAuth, buildAuthEvent, finishWithSignedEvent, onSignedEvent, setError, clearSuggestionTimer])

  const authWithBunker = useCallback(async (nip46token) => {
    if (activeFlowRef.current) return
    activeFlowRef.current = true
    setSuggestion(null)
    setStatus({ msg: 'Connecting to remote signer', error: false, loading: true })

    let client = null
    try {
      setSuggestionWithTimer('Having trouble? Make sure you used a fresh token or valid NIP-05 address')
      client = await connectBunker(nip46token, { onAuthUrl: challengeResolver })
      if (!mountedRef.current) return
      clearSuggestionTimer()
      await completeWithNip46Client(client)
    } catch (e) {
      setError(e)
    } finally {
      activeFlowRef.current = false
      client?.close()
      clearSuggestionTimer()
    }
  }, [challengeResolver, completeWithNip46Client, setError, setSuggestionWithTimer, clearSuggestionTimer])

  if (status.loading) {
    return (
      <>
        <div className='text-muted py-4 w-100 line-height-1 d-flex align-items-center gap-2'>
          <Moon className='spin fill-grey flex-shrink-0' width='30' height='30' />
          <span>{status.msg}</span>
        </div>
        {status.button && (
          <Button
            className='w-100'
            variant='primary'
            onClick={() => status.button.action()}
          >
            {status.button.label}
          </Button>
        )}
        {suggestion && (
          <div className='text-muted text-center small pt-2'>{suggestion}</div>
        )}
      </>
    )
  }

  const extensionSection = (
    <Button
      variant='nostr'
      className='line-height-md w-100'
      type='button'
      onClick={authWithExtension}
    >
      {text || 'Login'} with browser extension
    </Button>
  )

  const qrSection = (
    <div className='w-100 text-center'>
      <div className='small text-muted mb-2'>
        Scan with Amber, Monostr signer, or nsec.app
      </div>
      {qrUri && !qrExpired
        ? (
          <div className='d-inline-block p-3 bg-white rounded mb-2'>
            <QRCodeSVG value={qrUri} size={220} />
          </div>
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
      {qrUri && !qrExpired && (
        <div className='d-flex flex-column gap-2 mt-2'>
          <Button as='a' href={qrUri} variant='primary' className='w-100'>
            open in signer app
          </Button>
          <CopyChip value={qrUri} prefix={<Clipboard height={16} width={16} />} full />
        </div>
      )}
    </div>
  )

  return (
    <div className='w-100'>
      {status.error && <NostrError message={status.msg} />}
      {hasExtension
        ? (
          <>
            {extensionSection}
            <div className='text-center text-muted fw-bold my-3'>or</div>
            {qrSection}
          </>
          )
        : (
          <>
            {qrSection}
            <div className='text-center text-muted fw-bold my-3'>or</div>
            {extensionSection}
          </>
          )}
      <div className='mt-3'>
        <AccordianItem
          header={<span className='small text-muted'>use bunker:// link or NIP-05</span>}
          body={
            <Form
              initial={{ token: '' }}
              onSubmit={values => {
                if (!values.token) {
                  setError(new Error('Token or NIP-05 address is required'))
                } else {
                  authWithBunker(values.token)
                }
              }}
            >
              <Input
                label='Connect with token or NIP-05 address'
                name='token'
                placeholder='bunker://...  or NIP-05 address'
                required
              />
              <div className='mt-2'>
                <SubmitButton className='w-100' variant='primary'>
                  {text || 'Login'} with token or NIP-05
                </SubmitButton>
              </div>
            </Form>
          }
        />
      </div>
    </div>
  )
}

function NostrExplainer ({ text, children }) {
  const router = useRouter()
  return (
    <Container>
      <div className={styles.login}>
        <div className='w-100 mb-3 text-muted pointer' onClick={() => router.back()}><BackIcon /></div>
        <h3 className='w-100 pb-2'>
          {text || 'Login'} with Nostr
        </h3>
        <Row className='w-100 text-muted'>
          <Col className='ps-0 mb-4' md>
            <AccordianItem
              header='Which mobile / remote signers can I use?'
              body={
                <ul>
                  <li>
                    <a href='https://github.com/greenart7c3/Amber' target='_blank' rel='noreferrer'>Amber</a>
                    <ul>
                      <li>available for: Android (works with Monostr)</li>
                    </ul>
                  </li>
                  <li>
                    <a href='https://nsec.app/' target='_blank' rel='noreferrer'>nsec.app</a>
                    <ul>
                      <li>available for: web, mobile, and desktop</li>
                    </ul>
                  </li>
                  <li>
                    <a href='https://app.nsecbunker.com/' target='_blank' rel='noreferrer'>nsecBunker</a>
                    <ul>
                      <li>available as: SaaS or self-hosted</li>
                    </ul>
                  </li>
                </ul>
              }
            />
            <AccordianItem
              header='Which browser extensions can I use?'
              body={
                <ul>
                  <li>
                    <a href='https://getalby.com' target='_blank' rel='noreferrer'>Alby</a>
                    <ul>
                      <li>available for: Chrome, Firefox, and Safari</li>
                    </ul>
                  </li>
                  <li>
                    <a href='https://github.com/fiatjaf/nos2x' target='_blank' rel='noreferrer'>nos2x</a>
                    <ul>
                      <li>available for: Chrome</li>
                    </ul>
                  </li>
                  <li>
                    <a href='https://diegogurpegui.com/nos2x-fox/' target='_blank' rel='noreferrer'>nos2x-fox</a>
                    <ul>
                      <li>available for: Firefox</li>
                    </ul>
                  </li>
                  <li>
                    <a href='https://www.getflamingo.org/' target='_blank' rel='noreferrer'>Flamingo</a>
                    <ul>
                      <li>available for: Chrome</li>
                    </ul>
                  </li>
                  <li>
                    <a href='https://github.com/fiatjaf/horse' target='_blank' rel='noreferrer'>horse</a>
                    <ul>
                      <li>available for: Chrome (hardware signing)</li>
                    </ul>
                  </li>
                </ul>
              }
            />
          </Col>
          <Col md className='mx-auto' style={{ maxWidth: '320px' }}>
            {children}
          </Col>
        </Row>
      </div>
    </Container>
  )
}

export function NostrAuthWithExplainer ({ text, callbackUrl, multiAuth, signin }) {
  return (
    <NostrExplainer text={text}>
      <NostrAuth text={text} callbackUrl={callbackUrl} multiAuth={multiAuth} signin={signin} />
    </NostrExplainer>
  )
}
