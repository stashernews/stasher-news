/* eslint-env jest */
import { deleteAma } from '@/lib/ama/manage'
import { amaAllows } from '@/lib/ama/rules'

const now = new Date('2026-12-02T15:00:00Z')

beforeEach(() => jest.useFakeTimers().setSystemTime(now))
afterEach(() => jest.useRealTimers())

test.each([
  ['an expired no-show', null, '2026-12-02T14:00:00Z', true],
  ['a no-show whose posting window is still open', null, '2026-12-02T14:01:00Z', false],
  ['an ended AMA with a thread', 42, '2026-12-02T14:00:00Z', false]
])('delete eligibility for %s agrees with the admin action', async (_label, itemId, endsAt, canDelete) => {
  const ama = {
    id: 1,
    status: 'ISSUED',
    startsAt: new Date('2026-12-02T13:00:00Z'),
    endsAt: new Date(endsAt),
    itemId,
    updatedAt: new Date('2026-12-01T10:00:00Z')
  }
  const tx = {
    $queryRaw: async () => [{ id: ama.id }],
    ama: {
      findUnique: async () => ama,
      delete: jest.fn()
    },
    adminConfigChange: { create: jest.fn() }
  }
  const models = { $transaction: operation => operation(tx) }
  const opts = { expectedVersion: ama.updatedAt.toISOString(), actor: 'admin', reason: 'host did not post' }

  const result = deleteAma(models, ama.id, opts)
  if (canDelete) {
    await expect(result).resolves.toEqual({ ama })
    expect(tx.ama.delete).toHaveBeenCalledWith({ where: { id: ama.id } })
    expect(tx.adminConfigChange.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ field: 'delete', targetId: '1', reason: opts.reason })
    })
  } else {
    await expect(result).rejects.toThrow()
    expect(tx.ama.delete).not.toHaveBeenCalled()
    expect(tx.adminConfigChange.create).not.toHaveBeenCalled()
  }
  expect(amaAllows(ama, now).actions.includes('delete')).toBe(canDelete)
})
