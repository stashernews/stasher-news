/* eslint-env jest */
import preimageHandler from '@/pages/api/ots/preimage/[id]'
import proofHandler from '@/pages/api/ots/proof/[id]'
import getSSRApolloClient from '../../api/ssrApollo'
import models from '../../api/models'

jest.mock('../../api/ssrApollo', () => ({
  __esModule: true,
  default: jest.fn()
}))

jest.mock('../../api/models', () => ({
  __esModule: true,
  default: { item: { findUnique: jest.fn() } }
}))

function mockRes () {
  return {
    status: jest.fn().mockReturnThis(),
    end: jest.fn().mockReturnThis(),
    setHeader: jest.fn(),
    write: jest.fn()
  }
}

beforeEach(() => {
  jest.clearAllMocks()
})

const INVALID_IDS = ['abc', '0', '-1', '1\r\n2', '2147483648', '1.5', '', ['1', '2']]

test.each(INVALID_IDS)('both OTS endpoints return 404 for invalid id %j without querying', async (id) => {
  const res1 = mockRes()
  await preimageHandler({ query: { id } }, res1)
  expect(res1.status).toHaveBeenCalledWith(404)
  expect(res1.end).toHaveBeenCalled()
  expect(res1.setHeader).not.toHaveBeenCalled()

  const res2 = mockRes()
  await proofHandler({ query: { id } }, res2)
  expect(res2.status).toHaveBeenCalledWith(404)
  expect(res2.end).toHaveBeenCalled()
  expect(res2.setHeader).not.toHaveBeenCalled()

  expect(getSSRApolloClient).not.toHaveBeenCalled()
  expect(models.item.findUnique).not.toHaveBeenCalled()
})

test('missing, invisible, and deleted items return 404 cleanly without writing headers or bodies', async () => {
  const query = jest.fn()
  getSSRApolloClient.mockResolvedValue({ query })

  // Missing or invisible (e.g. PENDING_FEE / STOPPED / unfunded bounty)
  query.mockResolvedValue({ data: { item: null } })
  for (const handler of [preimageHandler, proofHandler]) {
    const res = mockRes()
    await handler({ query: { id: '42' } }, res)
    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.setHeader).not.toHaveBeenCalled()
    expect(res.write).not.toHaveBeenCalled()
  }
  expect(models.item.findUnique).not.toHaveBeenCalled()

  // Deleted item
  query.mockResolvedValue({ data: { item: { id: 42, otsHash: 'abc', deletedAt: new Date().toISOString() } } })
  for (const handler of [preimageHandler, proofHandler]) {
    const res = mockRes()
    await handler({ query: { id: '42' } }, res)
    expect(res.status).toHaveBeenCalledWith(404)
    expect(res.setHeader).not.toHaveBeenCalled()
    expect(res.write).not.toHaveBeenCalled()
  }
  expect(models.item.findUnique).not.toHaveBeenCalled()

  // Missing otsFile on proof endpoint
  query.mockResolvedValue({ data: { item: { id: 42, otsHash: 'abc', deletedAt: null } } })
  models.item.findUnique.mockResolvedValue({ otsFile: null, deletedAt: null })
  const proofRes = mockRes()
  await proofHandler({ query: { id: '42' } }, proofRes)
  expect(proofRes.status).toHaveBeenCalledWith(404)
  expect(proofRes.setHeader).not.toHaveBeenCalled()
  expect(proofRes.write).not.toHaveBeenCalled()

  // Item deleted between visibility query and otsFile load
  models.item.findUnique.mockResolvedValue({ otsFile: Buffer.from('proof'), deletedAt: new Date() })
  const deletedRes = mockRes()
  await proofHandler({ query: { id: '42' } }, deletedRes)
  expect(deletedRes.status).toHaveBeenCalledWith(404)
  expect(deletedRes.setHeader).not.toHaveBeenCalled()
  expect(deletedRes.write).not.toHaveBeenCalled()
})

test('visible stamped items return 200 with sanitized Content-Disposition headers', async () => {
  const item = { id: 42, parentOtsHash: 'aa', title: 'hi', text: 'body', url: null, otsHash: 'bb', deletedAt: null }
  getSSRApolloClient.mockResolvedValue({ query: jest.fn().mockResolvedValue({ data: { item } }) })
  const otsBytes = Buffer.from([1, 2, 3])
  models.item.findUnique.mockResolvedValue({ otsFile: otsBytes })

  const preRes = mockRes()
  await preimageHandler({ query: { id: '42' } }, preRes)
  expect(preRes.status).toHaveBeenCalledWith(200)
  expect(preRes.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="sn-item-42.json"')
  expect(preRes.write).toHaveBeenCalledWith(expect.any(String))

  const proofRes = mockRes()
  await proofHandler({ query: { id: '42' } }, proofRes)
  expect(proofRes.status).toHaveBeenCalledWith(200)
  expect(proofRes.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="sn-item-42.json.ots"')
  expect(proofRes.write).toHaveBeenCalledWith(otsBytes)
})
