/* eslint-env jest */
// Focused gating test: walled items must only ever push their indexable
// (teaser) text, never the locked body or the cosmetic [monerowall] marker.
jest.mock('web-push', () => ({ sendNotification: jest.fn() }))
jest.mock('../../api/models', () => ({
  user: { findUnique: jest.fn() },
  pushSubscription: { findMany: jest.fn() },
  $queryRawUnsafe: jest.fn()
}))
jest.mock('../../lib/user', () => ({ isMuted: jest.fn() }))

const WALL_ENABLED_AT = new Date('2026-09-18T00:00:00Z')

function item (over = {}) {
  return {
    id: 42,
    userId: 7,
    text: 'public intro\n[monerowall]\nsecret body',
    moneroWallEnabledAt: WALL_ENABLED_AT,
    moneroWallRemovedAt: null,
    netInvestment: 0,
    user: { name: 'alice' },
    ...over
  }
}

let webPush
let models
let isMuted
let webPushLib

beforeEach(() => {
  jest.clearAllMocks()
  process.env.VAPID_MAILTO = 'mailto:test@example.com'
  process.env.NEXT_PUBLIC_VAPID_PUBKEY = 'test-public-key'
  process.env.VAPID_PRIVKEY = 'test-private-key'
  process.env.NEXT_PUBLIC_URL = 'https://stasher.news'

  webPush = require('web-push')
  models = require('../../api/models')
  isMuted = require('../../lib/user').isMuted
  webPushLib = require('../../lib/webPush')

  isMuted.mockResolvedValue(false)
  models.user.findUnique.mockResolvedValue({ id: 99, name: 'alice', postsPiconerosFilter: null, commentsPiconerosFilter: null })
  models.user.findMany = jest.fn(async ({ where }) =>
    (where?.id?.in ?? []).map(id => ({ id, postsPiconerosFilter: null, commentsPiconerosFilter: null }))
  )
  models.mute = { findMany: jest.fn(async () => []) }
  models.siteSettings = { findUnique: jest.fn(async () => ({ defaultPostsFilterPiconeros: null, defaultCommentsFilterPiconeros: null })) }
  models.$queryRawUnsafe.mockResolvedValue([{ id: '1' }])
  models.pushSubscription.findMany.mockResolvedValue([{ id: 1, endpoint: 'https://fcm.googleapis.com/1', p256dh: 'p', auth: 'a' }])
  webPush.sendNotification.mockResolvedValue({})
})

function pushedBody () {
  expect(webPush.sendNotification).toHaveBeenCalledTimes(1)
  return JSON.parse(webPush.sendNotification.mock.calls[0][1]).notification.body
}

test('notifyMention pushes the teaser for a walled item', async () => {
  await webPushLib.notifyMention({ models, userId: 99, item: item() })

  const body = pushedBody()
  expect(body).toContain('public intro')
  expect(body).not.toContain('secret body')
  expect(body).not.toContain('[monerowall]')
})

test('notifyItemMention rewrites links on the gated teaser only', async () => {
  const referrerItem = item({ id: 7, text: 'see https://stasher.news/items/5\n[monerowall]\nsecret body' })

  await webPushLib.notifyItemMention({ models, referrerItem, refereeItem: item({ id: 42 }) })

  const body = pushedBody()
  expect(body).toBe('see #5')
})

test('notifyMention pushes walled items fully public after removal, minus the marker', async () => {
  const removed = item({ text: 'public intro\n[monerowall]\nnow public body', moneroWallRemovedAt: new Date('2026-09-20T00:00:00Z') })

  await webPushLib.notifyMention({ models, userId: 99, item: removed })

  const body = pushedBody()
  expect(body).toContain('now public body')
  expect(body).not.toContain('[monerowall]')
})

test('missing-user push filters follow promoted settings, including the batch path', async () => {
  models.user.findUnique.mockResolvedValue(null)
  models.user.findMany = jest.fn(async () => [])
  models.siteSettings = { findUnique: async () => ({ defaultPostsFilterPiconeros: 0n, defaultCommentsFilterPiconeros: 0n }) }
  const post = item({ title: 'post', netInvestment: -1n })
  expect(await webPushLib.meetsUserSatFilter(99, post)).toBe(false)
  expect(await webPushLib.getUsersPassingSatFilter([99], post)).toEqual(new Set())
})

test('subscription confirmation rejects instead of claiming activation after provider failure', async () => {
  webPush.sendNotification.mockRejectedValue({ statusCode: 401 })
  await expect(webPushLib.sendPushSubscriptionReply({ id: 1, endpoint: 'https://fcm.googleapis.com/1', p256dh: 'p', auth: 'a' })).rejects.toThrow()
})

test('long multibyte notification bodies stay within the encrypted push payload budget', async () => {
  await webPushLib.notifyMention({ models, userId: 99, item: item({ moneroWallEnabledAt: null, text: '🎉'.repeat(6000) }) })
  const payload = webPush.sendNotification.mock.calls[0][1]
  expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(3800)
  expect(JSON.parse(payload).notification.body).not.toContain('\uFFFD')
})

test('push delivery sets a socket timeout and a short message expiry', async () => {
  await webPushLib.sendPushSubscriptionReply({ id: 1, endpoint: 'https://fcm.googleapis.com/1', p256dh: 'p', auth: 'a' })
  const options = webPush.sendNotification.mock.calls[0][2]
  expect(options.timeout).toBeGreaterThan(0)
  expect(options.timeout).toBeLessThanOrEqual(10000)
  expect(options.TTL).toBeLessThanOrEqual(86400)
})

test('transient provider failures retry without discarding a valid subscription', async () => {
  jest.useFakeTimers()
  webPush.sendNotification.mockRejectedValueOnce({ statusCode: 503 }).mockResolvedValue({ statusCode: 201 })
  try {
    const sending = webPushLib.sendPushSubscriptionReply({ id: 1, endpoint: 'https://fcm.googleapis.com/1', p256dh: 'p', auth: 'a' })
    await jest.runAllTimersAsync()
    await sending
    expect(webPush.sendNotification).toHaveBeenCalledTimes(2)
  } finally {
    jest.useRealTimers()
  }
})

test.each(['http://push.example/1', 'https://127.0.0.1/1', 'https://[::1]/1', 'https://user:password@push.example/1', 'https://untrusted.example/push', 'https://fcm.googleapis.com.attacker.example/1', 'https://jmt17.google.com.attacker.example/1', 'https://other.google.com/fcm/send/test'])('refuses unsafe push endpoints: %s', async endpoint => {
  await expect(webPushLib.sendPushSubscriptionReply({ id: 1, endpoint, p256dh: 'p', auth: 'a' })).rejects.toThrow()
  expect(webPush.sendNotification).not.toHaveBeenCalled()
})

test('push sockets use the public-address DNS guard', async () => {
  await webPushLib.sendPushSubscriptionReply({ id: 1, endpoint: 'https://fcm.googleapis.com/1', p256dh: 'p', auth: 'a' })
  expect(webPush.sendNotification.mock.calls[0][2].agent.options.lookup).toBe(require('../../lib/ssrf').ssrfSafeLookup)
})

test('expired endpoint cleanup cannot delete a subscription moved to a different account', async () => {
  models.pushSubscription.deleteMany = jest.fn(async () => ({ count: 0 }))
  webPush.sendNotification.mockRejectedValue({ statusCode: 410 })
  await expect(webPushLib.sendPushSubscriptionReply({ id: 1, userId: 7, endpoint: 'https://fcm.googleapis.com/1', p256dh: 'p', auth: 'a' })).rejects.toThrow()
  expect(models.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: 1, endpoint: 'https://fcm.googleapis.com/1', userId: 7 } })
})

test.each(['https://fcm.googleapis.com/fcm/send/test', 'https://jmt17.google.com/fcm/send/test', 'https://updates.push.services.mozilla.com/wpush/v2/test', 'https://web.push.apple.com/test', 'https://wns2.notify.windows.com/test'])('accepts supported browser provider: %s', async endpoint => {
  await webPushLib.sendPushSubscriptionReply({ id: 1, endpoint, p256dh: 'p', auth: 'a' })
  expect(webPush.sendNotification).toHaveBeenCalledTimes(1)
})

test('persistent transient failures stop after three attempts', async () => {
  jest.useFakeTimers()
  webPush.sendNotification.mockRejectedValue({ statusCode: 503 })
  try {
    const rejected = expect(webPushLib.sendPushSubscriptionReply({ id: 1, endpoint: 'https://fcm.googleapis.com/1', p256dh: 'p', auth: 'a' })).rejects.toThrow()
    await jest.runAllTimersAsync()
    await rejected
    expect(webPush.sendNotification).toHaveBeenCalledTimes(3)
  } finally {
    jest.useRealTimers()
  }
})

test('notifyMentions builds payload and queries subscriptions once across recipients and caps at 25', async () => {
  const userIds = Array.from({ length: 35 }, (_, i) => 100 + i)
  models.mute.findMany.mockResolvedValue([{ muterId: 100 }])
  models.pushSubscription.findMany.mockResolvedValue(
    Array.from({ length: 24 }, (_, i) => ({ id: i + 1, userId: 101 + i, endpoint: `https://fcm.googleapis.com/${i + 1}`, p256dh: 'p', auth: 'a' }))
  )

  await webPushLib.notifyMentions({
    models,
    item: item({ moneroWallEnabledAt: null, text: 'hello **world**' }),
    userIds
  })

  expect(models.mute.findMany).toHaveBeenCalledTimes(1)
  expect(models.mute.findMany.mock.calls[0][0].where.muterId.in).toHaveLength(25)
  expect(models.$queryRawUnsafe).toHaveBeenCalledTimes(1)
  expect(models.pushSubscription.findMany).toHaveBeenCalledTimes(1)
  expect(models.pushSubscription.findMany.mock.calls[0][0].where.userId.in).toHaveLength(24)
  expect(webPush.sendNotification).toHaveBeenCalledTimes(24)
  const firstPayload = webPush.sendNotification.mock.calls[0][1]
  expect(webPush.sendNotification.mock.calls.every(call => call[1] === firstPayload)).toBe(true)
})

test('notifyMentions skips bios and skips payload work when all recipients are muted', async () => {
  await webPushLib.notifyMentions({ models, item: item({ bio: true }), userIds: [101] })
  expect(models.mute.findMany).not.toHaveBeenCalled()
  expect(webPush.sendNotification).not.toHaveBeenCalled()

  models.mute.findMany.mockResolvedValue([{ muterId: 101 }])
  await webPushLib.notifyMentions({ models, item: item({ moneroWallEnabledAt: null }), userIds: [101] })
  expect(models.$queryRawUnsafe).not.toHaveBeenCalled()
  expect(models.pushSubscription.findMany).not.toHaveBeenCalled()
  expect(webPush.sendNotification).not.toHaveBeenCalled()
})

test('notifyItemMentions deduplicates by author and prioritizes quote over plain mention', async () => {
  const referrerItem = item({
    id: 7,
    userId: 1,
    moneroWallEnabledAt: null,
    url: 'https://stasher.news/items/50',
    subNames: ['tech'],
    text: 'check https://stasher.news/items/50 and https://stasher.news/items/51'
  })
  const refereeItems = [
    { id: 51, userId: 20, parentId: null },
    { id: 50, userId: 20, parentId: null },
    { id: 52, userId: 30, parentId: null }
  ]
  models.pushSubscription.findMany.mockImplementation(async ({ where }) =>
    where.userId.in.map(id => ({ id, userId: id, endpoint: `https://fcm.googleapis.com/${id}`, p256dh: 'p', auth: 'a' }))
  )

  await webPushLib.notifyItemMentions({ models, referrerItem, refereeItems })

  expect(models.$queryRawUnsafe).toHaveBeenCalledTimes(1)
  expect(webPush.sendNotification).toHaveBeenCalledTimes(2)
  const payloads = webPush.sendNotification.mock.calls.map(c => JSON.parse(c[1]).notification)
  expect(payloads.find(p => p.tag === 'QUOTE-7-50').title).toBe('@alice quoted your post')
  expect(payloads.find(p => !p.tag).title).toBe('@alice mentioned one of your items')
})

test('large markdown bodies are truncated cleanly within the payload byte limit', async () => {
  const huge = ('**bold** [link](https://example.com) 🎉 ').repeat(30000)
  await webPushLib.notifyMentions({
    models,
    item: item({ moneroWallEnabledAt: null, text: huge }),
    userIds: [101]
  })
  const payload = webPush.sendNotification.mock.calls[0][1]
  const body = JSON.parse(payload).notification.body
  expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(3800)
  expect(body).not.toContain('\uFFFD')
  expect(body.endsWith('…')).toBe(true)
})

test('high surrogate sitting exactly at the 4096-char slice boundary is never split', async () => {
  // index 4095 is the high surrogate of '🎉'
  const text = 'a'.repeat(4095) + '🎉'.repeat(500)
  await webPushLib.notifyMentions({
    models,
    item: item({ moneroWallEnabledAt: null, text }),
    userIds: [101]
  })
  const payload = webPush.sendNotification.mock.calls[0][1]
  const body = JSON.parse(payload).notification.body
  expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(3800)
  expect(body).not.toContain('\uFFFD')
  expect(body.endsWith('…')).toBe(true)
})

test('notifyMentions uses injectedModels consistently and ignores invalid ids', async () => {
  const injected = {
    mute: { findMany: jest.fn(async () => []) },
    user: {
      findUnique: jest.fn(async () => ({ name: 'fallbackAuthor' })),
      findMany: jest.fn(async ({ where }) => where.id.in.map(id => ({ id, postsPiconerosFilter: null, commentsPiconerosFilter: null })))
    },
    siteSettings: { findUnique: jest.fn(async () => ({ defaultPostsFilterPiconeros: null, defaultCommentsFilterPiconeros: null })) },
    $queryRawUnsafe: jest.fn(async () => [{ id: '42' }]),
    pushSubscription: {
      findMany: jest.fn(async () => [{ id: 1, userId: 201, endpoint: 'https://fcm.googleapis.com/201', p256dh: 'p', auth: 'a' }])
    }
  }
  await webPushLib.notifyMentions({
    models: injected,
    item: item({ id: 42, moneroWallEnabledAt: null, user: undefined, text: 'hi' }),
    userIds: [0, NaN, 'abc', 201]
  })
  expect(injected.mute.findMany.mock.calls[0][0].where.muterId.in).toEqual([201])
  expect(injected.user.findUnique).toHaveBeenCalledTimes(1)
  expect(injected.user.findMany).toHaveBeenCalledTimes(1)
  expect(injected.$queryRawUnsafe).toHaveBeenCalledTimes(1)
  expect(injected.pushSubscription.findMany).toHaveBeenCalledTimes(1)
  expect(models.pushSubscription.findMany).not.toHaveBeenCalled()
  const payload = JSON.parse(webPush.sendNotification.mock.calls[0][1]).notification
  expect(payload.title).toBe('@fallbackAuthor mentioned you')
  // string '42' from subpath(...)::text matches numeric item.id 42 -> no ?commentId=42
  expect(payload.data.url).toBe('/items/42')
})

test('notifyMentions skips delivery when item row is missing from createItemUrl', async () => {
  models.$queryRawUnsafe.mockResolvedValue([])
  await webPushLib.notifyMentions({ models, item: item({ moneroWallEnabledAt: null }), userIds: [101] })
  expect(models.pushSubscription.findMany).not.toHaveBeenCalled()
  expect(webPush.sendNotification).not.toHaveBeenCalled()
})

test('notifyItemMentions caps at 25, skips bios, respects mutes, and preserves truncation after link rewrite', async () => {
  await webPushLib.notifyItemMentions({
    models,
    referrerItem: item({ bio: true }),
    refereeItems: [{ id: 1, userId: 10 }]
  })
  expect(models.mute.findMany).not.toHaveBeenCalled()

  const manyReferees = Array.from({ length: 35 }, (_, i) => ({ id: 500 + i, userId: 600 + i, parentId: null }))
  models.mute.findMany.mockResolvedValue([{ muterId: 600 }])
  const oldUrl = process.env.NEXT_PUBLIC_URL
  process.env.NEXT_PUBLIC_URL = 'https://stasher.news/'
  try {
    // Long enough to trigger >4096 pre-slice, with item links that shorten length below 4096
    const linkHeavy = 'https://stasher.news/items/12345 '.repeat(130)
    await webPushLib.notifyItemMentions({
      models,
      referrerItem: item({ id: 7, userId: 1, moneroWallEnabledAt: null, text: linkHeavy }),
      refereeItems: manyReferees
    })
  } finally {
    process.env.NEXT_PUBLIC_URL = oldUrl
  }
  expect(models.mute.findMany.mock.calls[0][0].where.muterId.in).toHaveLength(25)
  const sentBody = JSON.parse(webPush.sendNotification.mock.calls[0][1]).notification.body
  expect(sentBody).toContain('#12345')
  expect(sentBody.endsWith('…')).toBe(true)
})

test('notifyMention and notifyItemMention skip bios', async () => {
  await webPushLib.notifyMention({ models, userId: 99, item: item({ bio: true }) })
  await webPushLib.notifyItemMention({ models, referrerItem: item({ bio: true }), refereeItem: item({ id: 42 }) })
  expect(webPush.sendNotification).not.toHaveBeenCalled()
})

test('getUsersPassingSatFilter chunks queries above 500 ids', async () => {
  const ids = Array.from({ length: 1200 }, (_, i) => i + 1)
  const passing = await webPushLib.getUsersPassingSatFilter(ids, item({ title: 'post' }))
  expect(passing.size).toBe(1200)
  expect(models.user.findMany).toHaveBeenCalledTimes(3)
  expect(models.user.findMany.mock.calls.map(c => c[0].where.id.in.length)).toEqual([500, 500, 200])
})

test('notifyTerritorySubscribers groups recipients by subName and notifyItemParents splits direct vs descendant', async () => {
  const territoryModels = {
    $queryRaw: jest.fn(async () => [
      { userId: 10, subName: 'tech' },
      { userId: 11, subName: 'tech' },
      { userId: 12, subName: 'meta' }
    ]),
    user: { findUnique: jest.fn(async () => ({ id: 1, name: 'alice' })) },
    item: { findUnique: jest.fn(async () => null) }
  }
  models.pushSubscription.findMany.mockImplementation(async ({ where }) =>
    where.userId.in.map(id => ({ id, userId: id, endpoint: `https://fcm.googleapis.com/${id}`, p256dh: 'p', auth: 'a' }))
  )
  await webPushLib.notifyTerritorySubscribers({
    models: territoryModels,
    item: item({ id: 9, userId: 1, title: 'big post', subNames: ['tech', 'meta'] })
  })
  expect(models.$queryRawUnsafe).toHaveBeenCalledTimes(1)
  expect(models.pushSubscription.findMany).toHaveBeenCalledTimes(2)
  const titles = webPush.sendNotification.mock.calls.map(c => JSON.parse(c[1]).notification.title)
  expect(titles.filter(t => t.includes('~tech'))).toHaveLength(2)
  expect(titles.filter(t => t.includes('~meta'))).toHaveLength(1)

  jest.clearAllMocks()
  models.pushSubscription.findMany.mockImplementation(async ({ where }) =>
    where.userId.in.map(id => ({ id, userId: id, endpoint: `https://fcm.googleapis.com/${id}`, p256dh: 'p', auth: 'a' }))
  )
  models.$queryRawUnsafe.mockResolvedValue([{ id: '9' }])
  const parentModels = {
    $queryRaw: jest.fn(async () => [
      { userId: 20, isDirect: true },
      { userId: 21, isDirect: false }
    ]),
    user: { findUnique: jest.fn(async () => ({ id: 1, name: 'alice' })) },
    item: { findUnique: jest.fn(async () => ({ moneroWallEnabledAt: null })) }
  }
  await webPushLib.notifyItemParents({
    models: parentModels,
    item: item({ id: 9, userId: 1, parentId: 5, rootId: 5, moneroWallEnabledAt: null, text: 'reply' })
  })
  expect(models.$queryRawUnsafe).toHaveBeenCalledTimes(1)
  expect(models.pushSubscription.findMany).toHaveBeenCalledTimes(2)
  expect(models.pushSubscription.findMany.mock.calls[0][0].where).toEqual({ userId: { in: [20] } })
  expect(models.pushSubscription.findMany.mock.calls[1][0].where).toEqual({ userId: { in: [21] }, user: { noteAllDescendants: true } })
})

test('createPayload keeps JSON-escaped bodies within 3800 bytes and bounds send concurrency to 5', async () => {
  await webPushLib.notifyMentions({
    models,
    item: item({ moneroWallEnabledAt: null, text: '"\\\n'.repeat(2000) }),
    userIds: [101]
  })
  const escapedPayload = webPush.sendNotification.mock.calls[0][1]
  expect(Buffer.byteLength(escapedPayload, 'utf8')).toBeLessThanOrEqual(3800)

  jest.clearAllMocks()
  let active = 0
  let maxActive = 0
  webPush.sendNotification.mockImplementation(async () => {
    active++
    if (active > maxActive) maxActive = active
    await new Promise(resolve => setTimeout(resolve, 10))
    active--
    return {}
  })
  const subs = Array.from({ length: 15 }, (_, i) => ({ id: i + 1, userId: 100 + i, endpoint: `https://fcm.googleapis.com/${i + 1}`, p256dh: 'p', auth: 'a' }))
  models.pushSubscription.findMany.mockResolvedValue(subs)
  await webPushLib.notifyMentions({
    models,
    item: item({ moneroWallEnabledAt: null, text: 'hi' }),
    userIds: subs.map(s => s.userId)
  })
  expect(webPush.sendNotification).toHaveBeenCalledTimes(15)
  expect(maxActive).toBe(5)
})
