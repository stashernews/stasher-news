import Layout from '@/components/layout'
import Items from '@/components/items'
import { getGetServerSideProps } from '@/api/ssrApollo'
import NewHeader from '@/components/new-header'
import { useRouter } from 'next/router'
import { SUB_FULL, SUB_ITEMS } from '@/fragments/subs'
import { AMA_TURF, COMMENT_TYPE_QUERY } from '@/lib/constants'
import { useQuery } from '@apollo/client/react'
import PageLoading from '@/components/page-loading'
import { useMe } from '@/components/me'
import { COPY } from '@/lib/rebrand-copy'
import { AmaEvents } from '@/components/ama'
import TerritoryHeader from '@/components/territory-header'

const staticVariables = { sort: 'new' }

function variablesFunc (vars) {
  let type = vars?.type || ''

  if (type === 'bounties' && vars?.active) {
    type = 'bounties_active'
  }

  return ({
    includeComments: COMMENT_TYPE_QUERY.includes(vars.type),
    ...staticVariables,
    ...vars,
    type
  })
}

export const getServerSideProps = getGetServerSideProps({
  query: SUB_ITEMS,
  variables: variablesFunc,
  notFound: (data, vars) => vars.sub && !data.sub
})

export default function Index ({ ssrData }) {
  const router = useRouter()
  const { me } = useMe()
  const variables = variablesFunc(router.query)
  const { data } = useQuery(SUB_FULL, { variables })

  if (!data && !ssrData) return <PageLoading />
  const { sub } = data || ssrData

  const desperadosEmpty = variables.type === 'desperados' &&
    !!me &&
    me.privates?.postsPiconerosFilter == null &&
    me.privates?.commentsPiconerosFilter == null

  return (
    <Layout sub={sub?.name}>
      {sub && <TerritoryHeader sub={sub} />}
      <NewHeader sub={sub} />
      {sub?.name?.toLowerCase() === AMA_TURF && !COMMENT_TYPE_QUERY.includes(variables.type) && <AmaEvents />}
      <Items
        ssrData={ssrData}
        query={SUB_ITEMS}
        variables={variables}
        rank={variables.type !== 'comments'}
        emptyText={desperadosEmpty ? COPY.desperadosEmpty : undefined}
      />
    </Layout>
  )
}
