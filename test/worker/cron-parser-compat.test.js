/* eslint-env jest */

// pg-boss 9 schedules with cron-parser 4's parseExpression(), which
// cron-parser 5 removed. If a lockfile change pulls cron-parser 5 in under
// pg-boss 9, every schedule stops firing without a failing deploy — so pin
// the API the installed pair must keep providing.

const cronParser = require('cron-parser')

test('installed cron-parser provides the parse API pg-boss 9 schedules with', () => {
  expect(typeof cronParser.parseExpression).toBe('function')
  const interval = cronParser.parseExpression('0 0 * * 1', { tz: 'UTC' })
  expect(typeof interval.prev).toBe('function')
  expect(typeof interval.prev().getTime()).toBe('number')
})
