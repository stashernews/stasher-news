import Link from 'next/link'
import Layout from '@/components/layout'
import { getGetServerSideProps } from '@/api/ssrApollo'
import { CREATOR_REWARDS } from '@/fragments/rewards'
import CreatorRewardList from '@/components/creator-reward-list'
import { CREATOR_REWARDS_DESCRIPTION, CREATOR_REWARDS_TITLE } from '@/lib/seo'

export const getServerSideProps = getGetServerSideProps({ query: CREATOR_REWARDS })

export default function CreatorRewardsArchive ({ ssrData }) {
  return (
    <Layout title={CREATOR_REWARDS_TITLE} description={CREATOR_REWARDS_DESCRIPTION}>
      <div className='mt-3'>
        <small className='text-muted'><Link href='/rewards'>rewards</Link> / creator rewards archive</small>
        <h1 className='fs-4 mt-1 mb-1'>Creator rewards archive</h1>
        <p className='text-muted mb-0'>
          <small>
            Posts whose authors were awarded a creator reward, newest week first.{' '}
            <Link href='/faq#how-do-creator-rewards-work'>How creator rewards work</Link>
          </small>
        </p>
      </div>
      <CreatorRewardList query={CREATOR_REWARDS} variables={{}} ssrData={ssrData} />
    </Layout>
  )
}
