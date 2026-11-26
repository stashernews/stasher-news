import { useQuery } from '@apollo/client/react'
import { getGetServerSideProps } from '@/api/ssrApollo'
import { CenterLayout } from '@/components/layout'
import TurfGiftList from '@/components/turf-gift'
import { TURF_GIFTS } from '@/fragments/turfGift'

export const getServerSideProps = getGetServerSideProps({ query: TURF_GIFTS, authRequired: true })

export default function GiftPage ({ ssrData }) {
  const { data } = useQuery(TURF_GIFTS, { fetchPolicy: 'cache-and-network' })
  const gifts = (data ?? ssrData)?.turfGifts ?? []
  return (
    <CenterLayout>
      <h1 className='fs-3 mt-4'>Your turf gifts</h1>
      <TurfGiftList gifts={gifts} />
    </CenterLayout>
  )
}
