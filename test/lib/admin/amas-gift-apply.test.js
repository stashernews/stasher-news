/* eslint-env jest */
import { saveAdminAma, adminAmaAction } from '@/lib/admin/amas'
import { saveGiftCampaign, giftCampaignAction } from '@/lib/admin/gift-campaigns'
import { alert } from '../../../lib/alert'
import { logError } from '../../../lib/logger'
import { saveAma, issueAma } from '../../../lib/ama/manage'
import { saveCampaign, issueCampaign } from '../../../lib/turfGift/campaigns'

jest.mock('../../../lib/alert', () => ({ __esModule: true, alert: jest.fn() }))
jest.mock('../../../lib/logger', () => ({ __esModule: true, logError: jest.fn() }))
jest.mock('../../../lib/ama/manage', () => ({
  __esModule: true,
  saveAma: jest.fn(),
  issueAma: jest.fn(),
  cancelAma: jest.fn(),
  deleteAma: jest.fn()
}))
jest.mock('../../../lib/turfGift/campaigns', () => ({
  __esModule: true,
  CampaignError: class CampaignError extends Error {},
  addRecipients: jest.fn(),
  campaignAllows: jest.fn(),
  campaignStatus: jest.fn(),
  cancelCampaign: jest.fn(),
  closeCampaign: jest.fn(),
  deleteCampaign: jest.fn(),
  issueCampaign: jest.fn(),
  previewCampaign: jest.fn(),
  revokeGift: jest.fn(),
  saveCampaign: jest.fn()
}))

const savedEnv = { ...process.env }

beforeEach(() => {
  jest.clearAllMocks()
  process.env.ALERT_WEBHOOK_URL = 'https://alerts.invalid/test'
})

afterAll(() => {
  process.env = savedEnv
})

const CASES = [
  ['saveAdminAma', () => saveAdminAma({}, { input: { title: 't' }, create: true, reason: 'ok' }), saveAma, { ama: { id: 1, title: 't' }, changed: ['title'], refused: [] }],
  ['adminAmaAction', () => adminAmaAction({}, { id: 1, action: 'ISSUE', reason: 'ok', expectedVersion: 'v' }), issueAma, { ama: { id: 1, title: 't' } }],
  ['saveGiftCampaign', () => saveGiftCampaign({}, { input: { slug: 's', ruleParams: '{}' }, create: true, reason: 'ok' }), saveCampaign, { campaign: { slug: 's' }, changed: ['slug'], refused: [] }],
  ['giftCampaignAction', () => giftCampaignAction({}, { slug: 's', action: 'ISSUE', reason: 'ok' }), issueCampaign, { recipients: [1] }]
]

test.each(CASES)('%s refuses writes when ALERT_WEBHOOK_URL is unset', async (_name, invoke, target) => {
  delete process.env.ALERT_WEBHOOK_URL
  await expect(invoke()).rejects.toMatchObject({ code: 'ALERTS_NOT_CONFIGURED' })
  expect(target).not.toHaveBeenCalled()
})

test('rejects empty and over-long reasons before writing', async () => {
  await expect(saveAdminAma({}, { input: { title: 't' }, create: true, reason: '   ' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  await expect(adminAmaAction({}, { id: 1, action: 'ISSUE', reason: 'x'.repeat(501), expectedVersion: 'v' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  await expect(saveGiftCampaign({}, { input: { slug: 's', ruleParams: '{}' }, create: true, reason: '   ' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  await expect(giftCampaignAction({}, { slug: 's', action: 'ISSUE', reason: 'x'.repeat(501) })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(saveAma).not.toHaveBeenCalled()
  expect(issueAma).not.toHaveBeenCalled()
  expect(saveCampaign).not.toHaveBeenCalled()
  expect(issueCampaign).not.toHaveBeenCalled()
})

test.each(CASES)('%s logs alert delivery failures and returns alertDelivered: false', async (_name, invoke, target, result) => {
  target.mockResolvedValueOnce(result)
  alert.mockRejectedValueOnce(new Error('webhook down'))
  const out = await invoke()
  expect(out.applied).toBe(true)
  expect(out.alertDelivered).toBe(false)
  expect(logError).toHaveBeenCalledWith(expect.objectContaining({ applyId: out.applyId, err: expect.any(Error) }), expect.stringContaining('alert failed'))
})
