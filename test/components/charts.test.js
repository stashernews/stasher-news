/* eslint-env jest */

// The analytics charts receive the growth resolvers' spend series directly;
// DONATE must surface under a human label ('donation') in legends and
// tooltips, matching the other category labels derived by payTypeShortName.
import { transformData } from '@/components/charts'
import { legacySatsSeriesToMXmr } from '@/lib/format'

const countSeries = [
  { time: '2036-02-04T08:00:00.000Z', data: [] },
  {
    time: '2036-02-04T09:00:00.000Z',
    data: [
      { name: 'DONATE', value: 1 },
      { name: 'BOOST', value: 2 },
      { name: 'TERRITORY', value: 4 }
    ]
  }
]

describe('chart series transform', () => {
  test('labels donations and boosts and zero-fills an earlier bucket', () => {
    expect(transformData(countSeries)).toEqual([
      { time: countSeries[0].time, donation: 0, boost: 0, territory: 0 },
      { time: countSeries[1].time, donation: 1, boost: 2, territory: 4 }
    ])

    const amountSeries = legacySatsSeriesToMXmr([
      { time: countSeries[0].time, data: [] },
      {
        time: countSeries[1].time,
        data: [
          { name: 'DONATE', value: 2_100_000_000 },
          { name: 'BOOST', value: 25_000_000 },
          { name: 'TERRITORY', value: 10_000_000 }
        ]
      }
    ])
    expect(transformData(amountSeries)[1]).toEqual({
      time: countSeries[1].time, donation: 2100, boost: 25, territory: 10
    })
  })
})
