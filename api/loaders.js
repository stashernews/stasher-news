import DataLoader from 'dataloader'
import { getItemsById } from '@/api/resolvers/item'

export function createUserLoader (models) {
  return new DataLoader(async (ids) => {
    const users = await models.user.findMany({ where: { id: { in: [...ids] } } })
    const userMap = new Map(users.map(u => [u.id, u]))
    return ids.map(id => userMap.get(id) || null)
  })
}

export function createSubLoader (models) {
  return new DataLoader(async (names) => {
    const subs = await models.sub.findMany({ where: { name: { in: [...names] } } })
    const subMap = new Map(subs.map(s => [s.name, s]))
    return names.map(name => subMap.get(name) || null)
  })
}

// items as the viewer may see them, batched for quote cards across a feed
export function createQuotedItemLoader ({ models, me }) {
  return new DataLoader(async (ids) => {
    const items = await getItemsById(ids, { me, models })
    const itemMap = new Map(items.map(item => [Number(item.id), item]))
    return ids.map(id => itemMap.get(Number(id)) || null)
  })
}
