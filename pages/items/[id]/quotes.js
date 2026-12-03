import { QUOTES, QUOTES_WITH_ITEM } from '@/fragments/items'
import { getGetServerSideProps } from '@/api/ssrApollo'
import Items from '@/components/items'
import Layout from '@/components/layout'
import { useRouter } from 'next/router'
import { useQuery } from '@apollo/client/react'
import PageLoading from '@/components/page-loading'
import QuoteCard from '@/components/quote-card'

export const getServerSideProps = getGetServerSideProps({
  query: QUOTES_WITH_ITEM,
  notFound: data => !data.item
})

export default function Quotes ({ ssrData }) {
  const router = useRouter()

  const { data } = useQuery(QUOTES_WITH_ITEM, { variables: { id: router.query.id } })
  if (!data && !ssrData) return <PageLoading />

  const { item } = data || ssrData

  return (
    <Layout>
      <div className='fw-bold mt-2'>quotes of</div>
      <QuoteCard item={item} />
      <div className='mt-3'>
        <Items
          ssrData={ssrData}
          query={QUOTES}
          destructureData={data => data.quotes}
          variables={{ id: router.query.id }}
          noMoreText='no more quotes'
        />
      </div>
    </Layout>
  )
}
