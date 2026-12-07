import Layout from '@/components/layout'
import Items from '@/components/items'
import { useRouter } from 'next/router'
import { useQuery } from '@apollo/client/react'
import { getGetServerSideProps } from '@/api/ssrApollo'
import TopHeader from '@/components/top-header'
import TerritoryHeader from '@/components/territory-header'
import { SUB_FULL, SUB_ITEMS } from '@/fragments/subs'
import { AMA_TURF, COMMENT_TYPE_QUERY } from '@/lib/constants'
import { AmaEvents } from '@/components/ama'

const staticVariables = { sort: 'top' }
const variablesFunc = vars => {
  return ({ includeComments: COMMENT_TYPE_QUERY.includes(vars.type), ...staticVariables, ...vars })
}
export const getServerSideProps = getGetServerSideProps({
  query: SUB_ITEMS,
  variables: variablesFunc,
  notFound: (data, vars) => vars.sub && !data.sub
})

export default function Index ({ ssrData }) {
  const router = useRouter()
  const variables = variablesFunc(router.query)

  // The live turf record feeds the territory header and, once loaded, wins over
  // the server copy — so cache updates (subscribe, mute) re-render its buttons
  // like on Lit and New
  const { data } = useQuery(SUB_FULL, { variables })
  const sub = data?.sub || ssrData?.sub
  const subName = sub?.name || variables.sub

  return (
    <Layout sub={subName}>
      {sub && <TerritoryHeader sub={sub} />}
      <TopHeader sub={variables.sub} cat={variables.type} />
      {subName?.toLowerCase() === AMA_TURF && !COMMENT_TYPE_QUERY.includes(variables.type) && <AmaEvents />}
      <Items
        ssrData={ssrData}
        query={SUB_ITEMS}
        variables={variables}
        rank={variables.type !== 'comments'}
        noMoreText='NO MORE'
      />
    </Layout>
  )
}
