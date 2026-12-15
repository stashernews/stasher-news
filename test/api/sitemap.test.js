/* eslint-env jest */
import { getServerSideProps } from '@/pages/sitemap.xml'

// `@/` aliases resolve in import statements (rewritten at transform time) but
// not in jest.mock() strings, so the mock specifier here is a relative path.
// The route imports the Prisma client at module scope; the test never touches a database.
jest.mock('../../api/models', () => ({
  __esModule: true,
  default: {
    sub: { findMany: jest.fn(async () => []) },
    item: { findMany: jest.fn(async () => []) }
  }
}))

test('sitemap route writes XML with content type and cache headers', async () => {
  const res = { setHeader: jest.fn(), end: jest.fn() }
  const result = await getServerSideProps({ res })
  expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/xml; charset=utf-8')
  expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400')
  expect(res.end).toHaveBeenCalledWith(expect.stringContaining('<urlset'))
  expect(result).toEqual({ props: {} })
})
