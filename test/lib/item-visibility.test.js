/* eslint-env jest */
import fs from 'fs'
import path from 'path'
import { FUNDED_BOUNTY_STATUSES, authorOrLive, authorOrLiveWhere, authorOrLiveOrDeleted, authorOrLiveOrDeletedWhere, deletedItemProjection } from '@/lib/item-visibility'

// This suite needs none of the mocks the item-resolver suites use, because the
// gate no longer lives in that module's graph. Pin that: the tip resolver has
// to import this module on its own.
const source = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'item-visibility.js'), 'utf8')

test('the module imports nothing', () => {
  expect(source).not.toMatch(/^\s*(import|export)\b.*\bfrom\b/m)
  expect(source).not.toMatch(/\brequire\(/)
})

test('the SQL and the Prisma filter name the same funded statuses', () => {
  const sqlList = authorOrLive(null).match(/"Item"\."bountyStatus" IN \(([^)]*)\)/)[1]
  expect(sqlList.split(',').map(s => s.replace(/'/g, ''))).toEqual(FUNDED_BOUNTY_STATUSES)
  expect(authorOrLiveWhere(null).OR[0].AND[1].OR[1].bountyStatus.in).toEqual(FUNDED_BOUNTY_STATUSES)
})

test('only a signed-in caller gets the author override', () => {
  const live = { AND: [{ feeStatus: { not: 'PENDING_FEE' } }, { OR: [{ bountyPiconeros: 0n }, { bountyStatus: { in: FUNDED_BOUNTY_STATUSES } }] }] }
  expect(authorOrLiveWhere(null)).toEqual({ OR: [live] })
  expect(authorOrLiveWhere({ id: 9 })).toEqual({ OR: [{ userId: 9 }, live] })
  expect(authorOrLive({ id: 9 })).toBe(`("Item"."userId" = 9 OR ${authorOrLive(null)})`)
})

test('the tombstone read predicate admits a deleted row as well as author or live', () => {
  const live = { AND: [{ feeStatus: { not: 'PENDING_FEE' } }, { OR: [{ bountyPiconeros: 0n }, { bountyStatus: { in: FUNDED_BOUNTY_STATUSES } }] }] }
  expect(authorOrLiveOrDeletedWhere(null)).toEqual({ OR: [{ deletedAt: { not: null } }, live] })
  expect(authorOrLiveOrDeletedWhere({ id: 9 })).toEqual({ OR: [{ userId: 9 }, { deletedAt: { not: null } }, live] })
  expect(authorOrLiveOrDeleted(null)).toBe(`("Item"."deletedAt" IS NOT NULL OR ${authorOrLive(null)})`)
  expect(authorOrLiveOrDeleted({ id: 9 })).toBe(`("Item"."userId" = 9 OR "Item"."deletedAt" IS NOT NULL OR ${authorOrLive(null)})`)
})

// A deleted row is admitted to Item.parent/Item.root, but deletion does not
// blank the job columns. A non-author gets an explicit sanitized projection
// (read-time, so legacy rows are covered) while the author keeps the row.
describe('deletedItemProjection', () => {
  const deletedJob = {
    id: 7,
    parentId: null,
    rootId: null,
    userId: 9,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    deletedAt: new Date('2026-02-01T00:00:00Z'),
    subNames: ['jobs'],
    title: 'deleted by author',
    text: '*deleted by author*',
    // legacy/unblanked content and job fields
    company: 'Acme',
    location: 'Berlin',
    remote: true,
    uploadId: 44,
    noteId: 'private-note-id',
    url: 'https://example.com/job',
    pollCost: 100,
    pollOptions: [{ id: 1, option: 'yes' }],
    imgproxyUrls: { 'https://example.com/job': { url: 'signed' } },
    xPreview: { statusUrl: 'https://x.com/status/1' },
    addendumText: 'late addendum',
    addendumUpdatedAt: new Date('2026-01-15T00:00:00Z'),
    // non-null Item fields the page selects
    ncomments: 2,
    piconeros: 0n,
    bountyPiconeros: 0n,
    bountyStatus: 'UNFUNDED',
    feeStatus: 'FEE_NOT_REQUIRED'
  }

  test('a deleted row to a non-author keeps identity and the tombstone only', () => {
    const out = deletedItemProjection(deletedJob, { id: 10 })
    expect(out).not.toBe(deletedJob)
    for (const field of ['company', 'location', 'remote', 'uploadId', 'noteId', 'url', 'pollCost', 'pollOptions', 'imgproxyUrls', 'xPreview', 'addendumText', 'addendumUpdatedAt']) {
      expect(out[field]).toBeNull()
    }
    expect(out).toMatchObject({
      id: 7,
      userId: 9,
      createdAt: deletedJob.createdAt,
      deletedAt: deletedJob.deletedAt,
      subNames: ['jobs'],
      title: 'deleted by author',
      text: '*deleted by author*'
    })
    // fields the item page still selects (Item's non-null job/bounty fields)
    expect(out.bountyPiconeros).toBe(0n)
    expect(out.bountyStatus).toBe('UNFUNDED')
    expect(out.ncomments).toBe(2)
    expect(out.feeStatus).toBe('FEE_NOT_REQUIRED')
  })

  test('a legacy deleted row with real content is served as the canonical tombstone', () => {
    // Deletion writers blank title/text, but a row deleted by an older path (or
    // never blanked) can still carry the real content. The projection must not
    // trust the stored strings.
    const legacy = {
      ...deletedJob,
      title: 'Acme is hiring',
      text: 'the real body',
      noteId: 'private-note-id'
    }
    expect(deletedItemProjection(legacy, { id: 10 })).toMatchObject({
      title: 'deleted by author',
      text: null,
      noteId: null
    })
  })

  test('a legacy row whose real content only STARTS with the tombstone prefix is canonicalized', () => {
    // The writers produce exactly four strings (two title, two text). A
    // stored string that merely shares the prefix is real content — a title
    // like "deleted accounts …", a body opening with "*deleted scenes …".
    // The projection must not serve it: the prefix alone is not a tombstone.
    const legacy = {
      ...deletedJob,
      title: 'deleted accounts are a security hazard',
      text: '*deleted scenes from the film*',
      noteId: 'private-note-id'
    }
    const out = deletedItemProjection(legacy, { id: 10 })
    expect(out).toMatchObject({ title: 'deleted by author', text: null, noteId: null })
    const rendered = JSON.stringify(out, (k, v) => typeof v === 'bigint' ? v.toString() : v)
    expect(rendered).not.toContain('deleted accounts')
    expect(rendered).not.toContain('deleted scenes')
    // the author control still sees the row unchanged
    expect(deletedItemProjection(legacy, { id: 9 })).toBe(legacy)
  })

  test('only the exact writer-produced tombstone strings pass the whitelist', () => {
    for (const [title, text] of [
      ['deleted by author', '*deleted by author*'],
      ['deleted — fee never confirmed', '*deleted — fee never confirmed*']
    ]) {
      expect(deletedItemProjection({ ...deletedJob, title, text }, { id: 10 }))
        .toMatchObject({ title, text })
    }
    for (const title of ['deleted', 'deleted by author ', 'Deleted by author', 'deleted — fee never confirmed ', 'deleted accounts']) {
      expect(deletedItemProjection({ ...deletedJob, title }, { id: 10 }).title).toBe('deleted by author')
    }
    for (const text of ['*deleted', '*deleted by author', '*deleted by author* ', '*deleted scenes*']) {
      expect(deletedItemProjection({ ...deletedJob, text }, { id: 10 }).text).toBeNull()
    }
  })

  test('an anonymous caller is a non-author', () => {
    for (const me of [null, undefined]) {
      expect(deletedItemProjection(deletedJob, me).company).toBeNull()
    }
  })

  test('the author and every live row are returned unchanged', () => {
    expect(deletedItemProjection(deletedJob, { id: 9 })).toBe(deletedJob)
    expect(deletedItemProjection(deletedJob, { id: '9' })).toBe(deletedJob)
    const live = { ...deletedJob, deletedAt: null }
    expect(deletedItemProjection(live, { id: 10 })).toBe(live)
    expect(deletedItemProjection(null, { id: 10 })).toBeNull()
  })
})
