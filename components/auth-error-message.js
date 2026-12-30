import Link from 'next/link'

export const authErrorMessages = {
  OAuthSignin: 'Error constructing OAuth URL. Try again or choose a different method.',
  OAuthCallback: 'Error handling OAuth response. Try again or choose a different method.',
  OAuthCreateAccount: 'Could not create OAuth account. Try again or choose a different method.',
  EmailCreateAccount: 'Could not create Email account. Try again or choose a different method.',
  Callback: 'Could not authenticate. Try again or choose a different method.',
  OAuthAccountNotLinked: 'This auth method is linked to another account. To link to this account first unlink the other account.',
  EmailSignin: 'Failed to send email. Make sure you entered your email address correctly.',
  CredentialsSignin: 'Could not authenticate. Try again or choose a different method.',
  PhraseNoAccount: 'no account matches this phrase. sign up first?',
  NostrNoAccount: 'no account matches this key.',
  default: 'Auth failed. Try again or choose a different method.'
}

export function authErrorText (error) {
  if (!error) return null
  return authErrorMessages[error] ?? authErrorMessages.default
}

export function authErrorMessage (error, signin) {
  if (!error) return null

  const message = authErrorText(error)
  if (signin) {
    return (
      <>
        {message}
        <br />
        If you are new to Stasher News, please <Link className='fw-bold' href='/signup'>sign up</Link> first.
      </>
    )
  }

  return message
}
