/* eslint-env jest */
const { execFileSync } = require('node:child_process')
const path = require('node:path')

function runMentionsChild () {
  return JSON.parse(execFileSync(
    path.join('node_modules', '.bin', 'tsx'),
    ['--tsconfig', 'jsconfig.json', path.join('test', 'helpers', 'mentions-child.mjs')],
    { cwd: path.join(__dirname, '..', '..', '..'), encoding: 'utf8' }
  ))
}

test('extractMentions caps candidates at 50, deduplicates case-insensitively, and filters invalid item ids', () => {
  const out = runMentionsChild()
  expect(out.maxCandidates).toBe(50)
  expect(out.results).toEqual({
    capsUsers: true,
    capsItems: true,
    capsMixed: true,
    dedupesCaseInsensitive: true,
    dupesDoNotStarveNext: true,
    ignoresInvalidIds: true
  })
})
