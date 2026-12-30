/* eslint-env jest */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

test('every test/isolated/*.test.js suite and its database is wired into CI', () => {
  const root = process.cwd()
  const workflow = readFileSync(join(root, '.github/workflows/test.yml'), 'utf8')
  const isolatedDir = join(root, 'test/isolated')
  const suites = readdirSync(isolatedDir).filter(name => name.endsWith('.test.js')).sort()

  expect(suites.length).toBeGreaterThan(0)
  for (const file of suites) {
    const relPath = `test/isolated/${file}`
    expect(workflow).toContain(relPath)
    const source = readFileSync(join(isolatedDir, file), 'utf8')
    const match = source.match(/ISOLATED_DB\s*=\s*'([^']+)'/)
    if (match) {
      expect(workflow).toContain(match[1])
    }
  }
})
