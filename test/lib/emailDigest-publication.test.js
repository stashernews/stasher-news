/* eslint-env jest */
import prisma from '@/api/models'
import { gatherDigest } from '@/lib/emailDigest'

test('an older post published after the watermark enters the mention digest once', async () => {
  const [reader, author] = await prisma.$queryRaw`
    INSERT INTO users (name) VALUES (NULL), (NULL) RETURNING id`
  let post
  try {
    ;[post] = await prisma.$queryRaw`
      INSERT INTO "Item" ("userId", title, created_at, "feeStatus")
      VALUES (${author.id}::int, 'pending digest item', '2026-11-28', 'PENDING_FEE')
      RETURNING id`
    await prisma.mention.create({ data: { itemId: post.id, userId: reader.id } })
    await prisma.userSubscription.create({
      data: { followerId: reader.id, followeeId: author.id, postsSubscribedAt: new Date('2026-12-01T00:00:00Z') }
    })
    const now = new Date('2026-12-03T00:00:00Z')
    const user = { id: reader.id, noteMentions: true, emailDigestSentAt: new Date('2026-12-01T00:00:00Z') }
    const digest = () => gatherDigest({ models: prisma, user, now })
    expect((await digest()).mentions).toEqual([])

    await prisma.$executeRaw`
      UPDATE "Item" SET "feeStatus" = 'FEE_PAID', "feePublishedAt" = '2026-12-02'
      WHERE id = ${post.id}::int`
    expect((await digest()).mentions).toEqual([expect.objectContaining({
      id: post.id,
      sortTime: new Date('2026-12-02T00:00:00Z')
    })])
    user.noteMentions = false
    expect((await digest()).subscriptions).toEqual([expect.objectContaining({ id: post.id })])
    user.emailDigestSentAt = now
    expect((await gatherDigest({ models: prisma, user, now: new Date('2026-12-04T00:00:00Z') })).subscriptions).toEqual([])
  } finally {
    if (post) await prisma.item.delete({ where: { id: post.id } })
    await prisma.user.deleteMany({ where: { id: { in: [reader.id, author.id] } } })
    await prisma.$disconnect()
  }
})
