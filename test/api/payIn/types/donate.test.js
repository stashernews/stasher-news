/* eslint-env jest */
import { getInitial } from '@/api/payIn/types/donate'

// getInitial only needs a subaddress shape to build the monero: URI; the real
// reserveFeeSubaddress hits the fee pool's subaddress book, out of scope here.
jest.mock('../../../../api/monero/feePool', () => ({
  __esModule: true,
  reserveFeeSubaddress: async () => ({
    address: '5AWPhvfMuvWeePRNT192gwa9m63XHdzBmMxfizUhBJedJSqA1Y1BViTETV6uxyCS8Zf8Tz2KKEhHC8FjSRvuDgsd2JuAX6J',
    major: 0,
    minor: 0
  })
}))

const ME = { id: 7 }

describe('donate.getInitial', () => {
  test('defaults an omitted rewardsPct to the 50/50 donation split', async () => {
    const initial = await getInitial({}, { piconeros: 100_000_000n }, { me: ME })
    expect(initial.donationRewardsPct).toBe(50)
  })

  test('keeps an explicit rewardsPct', async () => {
    const initial = await getInitial({}, { piconeros: 100_000_000n, rewardsPct: 100 }, { me: ME })
    expect(initial.donationRewardsPct).toBe(100)
  })

  test('treats an explicit null rewardsPct like an omitted one', async () => {
    const initial = await getInitial({}, { piconeros: 100_000_000n, rewardsPct: null }, { me: ME })
    expect(initial.donationRewardsPct).toBe(50)
  })
})
