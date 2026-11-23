import { getGetServerSideProps } from '@/api/ssrApollo'
import { useRouter } from 'next/router'
import { useQuery } from '@apollo/client/react'
import { USER, USER_WITH_CREATOR_REWARDS } from '@/fragments/users'
import PageLoading from '@/components/page-loading'
import Custom404 from '../404'
import { UserLayout } from '.'
import CreatorRewardList from '@/components/creator-reward-list'

export const getServerSideProps = getGetServerSideProps({ query: USER_WITH_CREATOR_REWARDS })

export default function UserRewarded ({ ssrData }) {
  const router = useRouter()
  const variables = { ...router.query }

  const { data } = useQuery(USER, { variables })
  if (!data && !ssrData) return <PageLoading />

  const { user } = data || ssrData
  if (!user) return <Custom404 />

  return (
    <UserLayout user={user}>
      <CreatorRewardList query={USER_WITH_CREATOR_REWARDS} variables={variables} ssrData={ssrData} />
    </UserLayout>
  )
}
