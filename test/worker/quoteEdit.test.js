/* eslint-env jest */
import { notifyQuoteEdit } from '@/worker/quoteEdit'
import { notifyItemMention } from '@/lib/webPush'

jest.mock('../../lib/webPush', () => ({ notifyItemMention: jest.fn() }))

beforeAll(() => { process.env.NEXT_PUBLIC_URL = 'https://stasher.news' })

const item = over => ({ id: 10, url: null, subNames: ['ama'], parentId: null, deletedAt: null, feeStatus: 'FEE_PAID', ...over })

function models (referrer, referee, mention = { id: 1 }) {
  return {
    item: {
      findUnique: jest.fn(async ({ where }) =>
        where.id === referrer.id ? referrer : referee)
    },
    itemMention: { findFirst: jest.fn(async () => mention) }
  }
}

afterEach(() => notifyItemMention.mockClear())

test('does not push a quote edit superseded by another edit', async () => {
  const referrer = item({ id: 10, url: 'https://stasher.news/items/20' })
  const m = models(referrer, item({ id: 20 }))
  m.item.findUnique.mockImplementation(async ({ where }) =>
    where.id === 10 ? { ...referrer, url: `${process.env.NEXT_PUBLIC_URL}/items/21` } : item({ id: 20 }))
  await notifyQuoteEdit({ data: { itemId: 10, targetId: 20 }, models: m })
  expect(notifyItemMention).not.toHaveBeenCalled()
})

test('does not push a quote edit whose quote relation is gone', async () => {
  const referrer = item({ id: 10 })
  const referee = item({ id: 20 })
  const m = models(referrer, referee, null)
  m.item.findUnique.mockImplementation(async ({ where }) =>
    where.id === 10 ? { ...referrer, url: `${process.env.NEXT_PUBLIC_URL}/items/20` } : referee)
  await notifyQuoteEdit({ data: { itemId: 10, targetId: 20 }, models: m })
  expect(notifyItemMention).not.toHaveBeenCalled()
})

test('pushes a quote edit that still quotes its target', async () => {
  const referrer = item({ id: 10 })
  const referee = item({ id: 20 })
  const m = models(referrer, referee)
  m.item.findUnique.mockImplementation(async ({ where }) =>
    where.id === 10 ? { ...referrer, url: `${process.env.NEXT_PUBLIC_URL}/items/20` } : referee)
  await notifyQuoteEdit({ data: { itemId: 10, targetId: 20 }, models: m })
  expect(notifyItemMention).toHaveBeenCalledWith(expect.objectContaining({ quoteEdit: true }))
})

test('does not push a quote edit for a bio referrer', async () => {
  const referrer = item({ id: 10, bio: true, url: `${process.env.NEXT_PUBLIC_URL}/items/20` })
  const referee = item({ id: 20 })
  const m = models(referrer, referee)
  await notifyQuoteEdit({ data: { itemId: 10, targetId: 20 }, models: m })
  expect(notifyItemMention).not.toHaveBeenCalled()
})
