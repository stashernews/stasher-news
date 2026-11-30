/* eslint-env jest */
// Real-DB regression: authorOrLiveWhere must be valid Prisma.
// The DB column Item.feeStatus is NOT NULL, so a `{ feeStatus: null }` branch
// makes Prisma reject the whole filter — every real reply read/creation then
// fails. This test drives assertCommentableParent and Item.parent through the
// live client so the invalid filter is exercised end-to-end, not just by
// inspecting the captured `where` object.
import { PrismaClient } from '@prisma/client'
import resolvers, { assertCommentableParent } from '@/api/resolvers/item'

jest.mock('../../../components/editor', () => ({ __esModule: true, SNEditor: 'textarea' }))
jest.mock('../../../api/payIn', () => ({ __esModule: true, default: {} }))
jest.mock('../../../lib/lexical/server/html', () => ({ __esModule: true, lexicalHTMLGenerator: async () => '' }))

const prisma = new PrismaClient()
const created = { users: [], items: [] }

afterAll(async () => {
  // newest first: a reply references its parent and root, which blocks their deletion
  for (const id of [...created.items].reverse()) await prisma.item.delete({ where: { id } }).catch(() => {})
  for (const id of created.users) await prisma.user.delete({ where: { id } }).catch(() => {})
  await prisma.$disconnect()
})

async function createUser () {
  const user = await prisma.user.create({ data: {} })
  created.users.push(user.id)
  return user
}

async function createItem (userId, data) {
  const item = await prisma.item.create({
    data: { userId, title: 'parent post', subNames: ['meta'], text: 'body', ...data }
  })
  created.items.push(item.id)
  return item
}

describe('authorOrLiveWhere against the live database', () => {
  let author, stranger, pending, live, deletedLive, bounty, plantedReply, liveReply
  let pendingDeleted, bountyDeleted, pendingDeletedReply, bountyDeletedReply
  let deletedJob, deletedJobReply, legacyDeleted, legacyDeletedReply
  let prefixDeleted, prefixDeletedReply

  beforeAll(async () => {
    author = await createUser()
    stranger = await createUser()
    pending = await createItem(author.id, { feeStatus: 'PENDING_FEE' })
    live = await createItem(author.id, { feeStatus: 'FEE_PAID' })
    deletedLive = await createItem(author.id, { feeStatus: 'FEE_NOT_REQUIRED', deletedAt: new Date() })
    // a bounty nobody has funded is author-only too
    bounty = await createItem(author.id, { bountyPiconeros: 100000000000n, bountyStatus: 'UNFUNDED' })
    // replies under an unpaid and a live root: root { ... } on the reply is
    // the path by which a hidden item was read
    plantedReply = await createItem(stranger.id, { text: 'planted', parentId: pending.id, rootId: pending.id })
    liveReply = await createItem(stranger.id, { text: 'ordinary', parentId: live.id, rootId: live.id })
    // a reply planted while the parent was still PENDING_FEE, then the parent
    // is deleted: the read surfaces must resolve the sanitized tombstone even
    // though the fee gate alone would hide it
    pendingDeleted = await createItem(author.id, { feeStatus: 'PENDING_FEE' })
    pendingDeletedReply = await createItem(stranger.id, { text: 'reply', parentId: pendingDeleted.id, rootId: pendingDeleted.id })
    await prisma.item.update({
      where: { id: pendingDeleted.id },
      data: { deletedAt: new Date(), title: 'deleted by author', text: '*deleted by author*' }
    })
    bountyDeleted = await createItem(author.id, { bountyPiconeros: 100000000000n, bountyStatus: 'UNFUNDED' })
    bountyDeletedReply = await createItem(stranger.id, { text: 'reply', parentId: bountyDeleted.id, rootId: bountyDeleted.id })
    await prisma.item.update({
      where: { id: bountyDeleted.id },
      data: { deletedAt: new Date(), title: 'deleted by author', text: '*deleted by author*' }
    })
    // a deleted unpaid job: deletion blanks content but never the job columns,
    // so a non-author must get the sanitized projection rather than the row
    deletedJob = await createItem(author.id, {
      subNames: ['jobs'],
      company: 'Acme',
      location: 'Berlin',
      remote: true,
      uploadId: 99,
      url: 'https://example.com/job',
      pollCost: 1
    })
    deletedJobReply = await createItem(stranger.id, { text: 'reply', parentId: deletedJob.id, rootId: deletedJob.id })
    await prisma.item.update({
      where: { id: deletedJob.id },
      data: { deletedAt: new Date(), title: 'deleted by author', text: '*deleted by author*' }
    })
    // a legacy deleted row: deletedAt set without the tombstone rewrite, so the
    // real title/text (and the private job reference) survive in the row
    legacyDeleted = await createItem(author.id, {
      title: 'Acme is hiring',
      text: 'the real body',
      noteId: 'legacy-note-id'
    })
    legacyDeletedReply = await createItem(stranger.id, { text: 'reply', parentId: legacyDeleted.id, rootId: legacyDeleted.id })
    await prisma.item.update({
      where: { id: legacyDeleted.id },
      data: { deletedAt: new Date() }
    })
    // a legacy deleted row whose REAL content merely starts with the tombstone
    // prefix: the prefix alone is not a tombstone, so it must be canonicalized
    prefixDeleted = await createItem(author.id, {
      title: 'deleted accounts are a security hazard',
      text: '*deleted scenes from the film*',
      noteId: 'prefix-note-id'
    })
    prefixDeletedReply = await createItem(stranger.id, { text: 'reply', parentId: prefixDeleted.id, rootId: prefixDeleted.id })
    await prisma.item.update({
      where: { id: prefixDeleted.id },
      data: { deletedAt: new Date() }
    })
  })

  test('assertCommentableParent refuses a PENDING_FEE parent for a stranger', async () => {
    await expect(assertCommentableParent({ models: prisma, me: { id: stranger.id }, parentId: pending.id }))
      .rejects.toThrow('cannot comment on unpaid item')
  })

  test('assertCommentableParent resolves a live and a deleted (tombstone) parent', async () => {
    await expect(assertCommentableParent({ models: prisma, me: { id: stranger.id }, parentId: live.id })).resolves.toBeUndefined()
    await expect(assertCommentableParent({ models: prisma, me: { id: stranger.id }, parentId: deletedLive.id })).resolves.toBeUndefined()
  })

  test('Item.parent returns null for a PENDING_FEE parent and the row otherwise', async () => {
    await expect(resolvers.Item.parent({ id: 0, parentId: pending.id }, null, { models: prisma, me: { id: stranger.id } })).resolves.toBeNull()
    await expect(resolvers.Item.parent({ id: 0, parentId: live.id }, null, { models: prisma, me: { id: stranger.id } })).resolves.toMatchObject({ id: live.id })
    await expect(resolvers.Item.parent({ id: 0, parentId: deletedLive.id }, null, { models: prisma, me: { id: stranger.id } })).resolves.toMatchObject({ id: deletedLive.id })
  })

  test('Item.parent resolves a PENDING_FEE parent deleted after the reply was planted, as a sanitized tombstone', async () => {
    await expect(resolvers.Item.parent(pendingDeletedReply, null, { models: prisma, me: { id: stranger.id } }))
      .resolves.toMatchObject({ id: pendingDeleted.id, title: 'deleted by author', text: '*deleted by author*' })
    await expect(resolvers.Item.parent(pendingDeletedReply, null, { models: prisma, me: null }))
      .resolves.toMatchObject({ id: pendingDeleted.id, title: 'deleted by author' })
  })

  test('Item.parent resolves a deleted unfunded bounty for a stranger who replied under it', async () => {
    await expect(resolvers.Item.parent(bountyDeletedReply, null, { models: prisma, me: { id: stranger.id } }))
      .resolves.toMatchObject({ id: bountyDeleted.id, title: 'deleted by author', text: '*deleted by author*' })
  })

  test('commenting on the deleted unpaid parent is still refused', async () => {
    await expect(assertCommentableParent({ models: prisma, me: { id: stranger.id }, parentId: pendingDeleted.id }))
      .rejects.toThrow('cannot comment on unpaid item')
    await expect(assertCommentableParent({ models: prisma, me: { id: stranger.id }, parentId: bountyDeleted.id }))
      .rejects.toThrow('cannot comment on unpaid item')
  })

  test('the author still reads their own PENDING_FEE parent', async () => {
    await expect(assertCommentableParent({ models: prisma, me: { id: author.id }, parentId: pending.id })).resolves.toBeUndefined()
  })

  test('an unfunded bounty is refused as a parent for a stranger and read by its author', async () => {
    await expect(assertCommentableParent({ models: prisma, me: { id: stranger.id }, parentId: bounty.id }))
      .rejects.toThrow('cannot comment on unpaid item')
    await expect(resolvers.Item.parent({ id: 0, parentId: bounty.id }, null, { models: prisma, me: { id: stranger.id } })).resolves.toBeNull()
    await expect(assertCommentableParent({ models: prisma, me: { id: author.id }, parentId: bounty.id })).resolves.toBeUndefined()
    await expect(resolvers.Item.parent({ id: 0, parentId: bounty.id }, null, { models: prisma, me: { id: author.id } })).resolves.toMatchObject({ id: bounty.id })
  })

  test('Item.root hides an unpaid root from a stranger and an anonymous caller, and resolves it for the author', async () => {
    expect(plantedReply.rootId).toBe(pending.id)
    // The raw read yields an empty result for them. The resolver returns that
    // as undefined rather than null (an empty result destructured); GraphQL
    // reports both as a null field, so both count as "no row" here.
    for (const me of [{ id: stranger.id }, null]) {
      const root = await resolvers.Item.root(plantedReply, null, { models: prisma, me })
      expect(root ?? null).toBeNull()
    }
    await expect(resolvers.Item.root(plantedReply, null, { models: prisma, me: { id: author.id } })).resolves.toMatchObject({ id: pending.id, title: 'parent post' })
  })

  test('Item.root still resolves a live root for anyone', async () => {
    await expect(resolvers.Item.root(liveReply, null, { models: prisma, me: null })).resolves.toMatchObject({ id: live.id })
    await expect(resolvers.Item.root(liveReply, null, { models: prisma, me: { id: stranger.id } })).resolves.toMatchObject({ id: live.id })
  })

  test('Item.root resolves the deleted unpaid root tombstone for a stranger', async () => {
    await expect(resolvers.Item.root(pendingDeletedReply, null, { models: prisma, me: { id: stranger.id } }))
      .resolves.toMatchObject({ id: pendingDeleted.id, title: 'deleted by author', text: '*deleted by author*' })
    await expect(resolvers.Item.root(bountyDeletedReply, null, { models: prisma, me: { id: stranger.id } }))
      .resolves.toMatchObject({ id: bountyDeleted.id, title: 'deleted by author' })
  })

  test('a deleted job read through parent/root is a sanitized projection for a non-author', async () => {
    const fields = ['company', 'location', 'remote', 'uploadId', 'url', 'pollCost', 'imgproxyUrls', 'xPreview']
    for (const resolver of ['parent', 'root']) {
      const out = await resolvers.Item[resolver](deletedJobReply, null, { models: prisma, me: { id: stranger.id } })
      expect(out).not.toBeNull()
      // identity, linkage and the tombstone survive...
      expect(out).toMatchObject({
        id: deletedJob.id,
        parentId: null,
        rootId: null,
        userId: author.id,
        deletedAt: expect.any(Date),
        subNames: ['jobs'],
        title: 'deleted by author',
        text: '*deleted by author*'
      })
      // ...the content and job fields do not
      for (const field of fields) expect(out[field]).toBeNull()
      // the item page's non-null job/bounty selection still satisfies GraphQL
      for (const field of ['piconeros', 'bountyPiconeros', 'bountyStatus', 'feeStatus', 'ncomments', 'boost', 'upvotes']) {
        expect(out).toHaveProperty(field)
        expect(out[field]).not.toBeUndefined()
      }
      // the tombstone still reads as a job
      await expect(resolvers.Item.isJob(out, null, { models: prisma })).resolves.toBe(true)
    }
    // anonymous callers are non-authors too
    const anon = await resolvers.Item.parent(deletedJobReply, null, { models: prisma, me: null })
    expect(anon.company).toBeNull()
    expect(anon.uploadId).toBeNull()
  })

  test('a legacy deleted row with real content is served as the canonical tombstone', async () => {
    for (const resolver of ['parent', 'root']) {
      for (const me of [{ id: stranger.id }, null]) {
        const out = await resolvers.Item[resolver](legacyDeletedReply, null, { models: prisma, me })
        expect(out).toMatchObject({
          id: legacyDeleted.id,
          title: 'deleted by author',
          text: null,
          noteId: null
        })
      }
    }
    // the author still reads their row unchanged
    await expect(resolvers.Item.parent(legacyDeletedReply, null, { models: prisma, me: { id: author.id } }))
      .resolves.toMatchObject({
        id: legacyDeleted.id,
        title: 'Acme is hiring',
        text: 'the real body',
        noteId: 'legacy-note-id'
      })
  })

  test('a legacy deleted row whose real content only starts with the tombstone prefix is still canonicalized', async () => {
    const lexicalStateLoader = { load: jest.fn(async ({ text }) => ({ text })) }
    for (const resolver of ['parent', 'root']) {
      for (const me of [{ id: stranger.id }, null]) {
        const out = await resolvers.Item[resolver](prefixDeletedReply, null, { models: prisma, me })
        expect(out).toMatchObject({
          id: prefixDeleted.id,
          title: 'deleted by author',
          text: null,
          noteId: null
        })
        // no surface may echo the stored content: the row, the excerpt, the
        // lexical state or the rendered HTML
        const rendered = JSON.stringify(out, (k, v) => typeof v === 'bigint' ? v.toString() : v)
        expect(rendered).not.toContain('deleted accounts')
        expect(rendered).not.toContain('deleted scenes')
        const ctx = { models: prisma, me, lexicalStateLoader }
        expect(await resolvers.Item.excerpt(out, null, ctx)).toBeNull()
        expect(await resolvers.Item.lexicalState(out, null, ctx)).toBeNull()
        expect(await resolvers.Item.html(out, null, ctx)).toBeNull()
        expect(lexicalStateLoader.load).not.toHaveBeenCalled()
      }
    }
    // the author still reads their row unchanged
    await expect(resolvers.Item.parent(prefixDeletedReply, null, { models: prisma, me: { id: author.id } }))
      .resolves.toMatchObject({
        id: prefixDeleted.id,
        title: 'deleted accounts are a security hazard',
        text: '*deleted scenes from the film*',
        noteId: 'prefix-note-id'
      })
  })

  test('the author still reads their deleted job unchanged', async () => {
    for (const resolver of ['parent', 'root']) {
      const out = await resolvers.Item[resolver](deletedJobReply, null, { models: prisma, me: { id: author.id } })
      expect(out).toMatchObject({
        id: deletedJob.id,
        company: 'Acme',
        location: 'Berlin',
        remote: true,
        uploadId: 99,
        url: 'https://example.com/job',
        pollCost: 1
      })
    }
  })
})
