import Layout from '@/components/layout'
import { useQuery } from '@apollo/client/react'
import UserHeader from '@/components/user-header'
import Button from 'react-bootstrap/Button'
import styles from '@/styles/user.module.css'
import { useState } from 'react'
import ItemFull from '@/components/item-full'
import { Form, SNInput } from '@/components/form'
import { useMe } from '@/components/me'
import { USER_FULL } from '@/fragments/users'
import { getGetServerSideProps } from '@/api/ssrApollo'
import { FeeButtonProvider } from '@/components/fee-button'
import { bioSchema } from '@/lib/validate'
import { MAX_BIO_TEXT_LENGTH } from '@/lib/constants'
import { useRouter } from 'next/router'
import PageLoading from '@/components/page-loading'
import Custom404 from '../404'
import { ItemButtonBar } from '@/components/post'
import useItemSubmit from '@/components/use-item-submit'
import { UPSERT_BIO } from '@/fragments/payIn'

export const getServerSideProps = getGetServerSideProps({
  query: USER_FULL,
  notFound: data => !data.user
})

export function BioForm ({ handleDone, bio, me }) {
  const onSubmit = useItemSubmit(UPSERT_BIO, {
    navigateOnSubmit: false,
    payInMutationOptions: {
      cachePhases: {
        onMutationResult (cache, { data: { upsertBio: { payerPrivates: { result } } } }) {
          if (!result) return

          const itemCacheId = cache.identify({ __typename: 'Item', id: result.id })
          if (itemCacheId) {
            cache.modify({
              id: itemCacheId,
              fields: {
                text (existingText) {
                  return result.text ?? existingText
                },
                html (existingHtml) {
                  return result.html ?? existingHtml
                },
                lexicalState (existingLexicalState) {
                  return result.lexicalState ?? existingLexicalState
                }
              }
            })
          }

          cache.modify({
            id: `User:${me.id}`,
            fields: {
              bio (existingBio, { toReference }) {
                const bioRef = toReference({
                  __typename: 'Item',
                  id: result.id
                })
                return bioRef || existingBio
              },
              bioId () {
                return Number(result.id)
              }
            }
          })
        }
      }
    },
    onSuccessfulSubmit: (data, { resetForm }) => {
      handleDone?.()
    }
  })

  return (
    <div className={styles.createFormContainer}>
      <FeeButtonProvider>
        <Form
          initial={{
            text: bio?.text || ''
          }}
          schema={bioSchema}
          onSubmit={onSubmit}
          storageKeyPrefix={`bio-${me.id}`}
        >
          <SNInput
            topLevel
            name='text'
            minRows={6}
            lengthOptions={{ maxLength: MAX_BIO_TEXT_LENGTH, show: true }}
          />
          <ItemButtonBar createText='save' onCancel={handleDone} />
        </Form>
      </FeeButtonProvider>
    </div>
  )
}

export function UserLayout ({ user, children, containClassName }) {
  return (
    <Layout user={user} footer footerLinks={false} containClassName={containClassName}>
      <UserHeader user={user} />
      {children}
    </Layout>
  )
}

export default function User ({ ssrData }) {
  const [create, setCreate] = useState(false)
  const [edit, setEdit] = useState(false)
  const router = useRouter()
  const { me } = useMe()

  const { data } = useQuery(USER_FULL, { variables: { ...router.query } })
  if (!data && !ssrData) return <PageLoading />

  const { user } = data || ssrData
  // unknown names resolve user:null on the client (issue #14) — render 404
  // content instead of crashing on user.name below
  if (!user) return <Custom404 />
  const mine = me?.name === user.name

  return (
    <UserLayout user={user} containClassName={!user.bio && mine && styles.contain}>
      {user.bio
        ? (edit
            ? (
              <div className={styles.create}>
                <BioForm bio={user.bio} me={me} handleDone={() => setEdit(false)} />
              </div>)
            : <ItemFull item={user.bio} bio handleClick={setEdit} />
          )
        : (mine &&
          <div className={styles.create}>
            {create
              ? <BioForm me={me} handleDone={() => setCreate(false)} />
              : (
                  mine &&
                    <div className='text-center'>
                      <Button
                        onClick={setCreate}
                        size='md' variant='secondary'
                      >create bio
                      </Button>
                      <small className='d-block mt-3 text-muted'>your bio is also a post introducing yourself to other stashers</small>
                    </div>
                )}
          </div>)}
    </UserLayout>
  )
}
