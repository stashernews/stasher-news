import getSSRApolloClient from '@/api/ssrApollo'
import { ITEM_OTS } from '@/fragments/items'
import stringifyCanon from 'canonical-json'

export default async function handler (req, res) {
  const rawId = req.query?.id
  if (typeof rawId !== 'string' || !/^[1-9][0-9]{0,9}$/.test(rawId)) {
    return res.status(404).end()
  }
  const itemId = Number(rawId)
  if (itemId > 2147483647) {
    return res.status(404).end()
  }

  const client = await getSSRApolloClient({ req, res })
  const { data } = await client.query({
    query: ITEM_OTS,
    variables: { id: String(itemId) }
  })

  if (!data?.item || data.item.deletedAt) {
    return res.status(404).end()
  }

  const { item } = data
  const itemString = stringifyCanon({ parentHash: item.parentOtsHash, title: item.title, text: item.text, url: item.url })

  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Content-Disposition', `attachment; filename="sn-item-${itemId}.json"`)
  res.write(itemString)
  res.status(200).end()
}
