import models from '@/api/models'
import getSSRApolloClient from '@/api/ssrApollo'
import { ITEM_OTS } from '@/fragments/items'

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
  if (!data?.item || !data.item.otsHash || data.item.deletedAt) {
    return res.status(404).end()
  }

  const item = await models.item.findUnique({ where: { id: itemId }, select: { otsFile: true, deletedAt: true } })
  if (!item?.otsFile || item.deletedAt) {
    return res.status(404).end()
  }

  res.setHeader('Content-Type', 'application/octet-stream')
  res.setHeader('Content-Disposition', `attachment; filename="sn-item-${itemId}.json.ots"`)
  res.write(item.otsFile)
  res.status(200).end()
}
