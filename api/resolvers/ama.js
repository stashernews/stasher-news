import { GqlAuthenticationError, GqlInputError } from '@/lib/error'
import { amaStatus, postClosesAt, postOpensAt, STARTING_NOTICE_MS } from '@/lib/ama/rules'
import { scheduleAmaPushes } from '@/lib/ama/jobs'
import { amaCount, amaForThread, amaPublished, isAmaHostItem, isAnsweredQuestion, readAma, readAmas } from '@/lib/ama/read'
import { SELECT, activeOrMine, getItem, itemQueryWithMeta, payInJoinFilter, threadCommentsGate } from './item'

// The id of the question an item sits under: the second label of its path.
const questionIdOf = path => Number(String(path).split('.')[1])

export default {
  Query: {
    amas: (parent, { when }, { models }) => readAmas(models, when),
    ama: async (parent, { id }, { models }) => {
      const ama = await readAma(models, id)
      return ama?.status === 'ISSUED' ? ama : null
    },
    amaAnswers: async (parent, { itemId }, ctx) => {
      const { me, models } = ctx
      const thread = await models.item.findUnique({ where: { id: Number(itemId) } })
      if (!thread || thread.parentId != null) return []
      const ama = await amaForThread(ctx, thread)
      if (!ama) return []
      if ((await threadCommentsGate(thread, ctx))?.locked) return []
      const rows = await itemQueryWithMeta({
        me,
        models,
        query: `
          ${SELECT}
          FROM "Item"
          ${payInJoinFilter(me)}
          WHERE "Item".path <@ (SELECT path FROM "Item" WHERE id = $1)
            AND "Item".id <> $1
            AND "Item"."deletedAt" IS NULL
            AND ${activeOrMine(me)}
            AND ${amaPublished('"Item"')}
            AND (
              ("Item"."parentId" = $1 AND "Item"."userId" <> ALL($2::int[])
                AND EXISTS (
                  SELECT 1 FROM "Item" h
                  WHERE h.path <@ "Item".path AND h.id <> "Item".id
                    AND h."userId" = ANY($2::int[]) AND h."deletedAt" IS NULL
                    AND ${amaPublished('h')}))
              OR ("Item"."parentId" <> $1 AND "Item"."userId" = ANY($2::int[])))`,
        orderBy: 'ORDER BY "Item".created_at ASC, "Item".id ASC'
      }, Number(itemId), ama.hostIds)
      const questions = new Map()
      for (const row of rows) {
        if (Number(row.parentId) === Number(itemId)) questions.set(Number(row.id), { question: row, answers: [] })
      }
      for (const row of rows) {
        if (Number(row.parentId) === Number(itemId)) continue
        questions.get(questionIdOf(row.path))?.answers.push(row)
      }
      return [...questions.values()].filter(q => q.answers.length > 0)
    }
  },

  Mutation: {
    toggleAmaReminder: async (parent, { amaId }, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      const id = Number(amaId)
      await models.$transaction(async tx => {
        const [ama] = await tx.$queryRaw`SELECT * FROM "Ama" WHERE id = ${id}::int FOR NO KEY UPDATE`
        if (!ama || ama.status !== 'ISSUED') throw new GqlInputError('AMA not found')
        const status = amaStatus(ama)
        if (status !== 'WAITING' && status !== 'OPEN') throw new GqlInputError('this AMA has already started')
        const where = { amaId: id, userId: me.id }
        const { count } = await tx.amaReminder.deleteMany({ where })
        if (count) return

        await tx.amaReminder.create({ data: where })
        if (ama.itemId && ama.startsAt.getTime() - Date.now() <= STARTING_NOTICE_MS) {
          await scheduleAmaPushes(tx, 'amaStarting', ama, [me.id])
        }
      })
      return await readAma(models, id)
    }
  },

  Ama: {
    status: ama => amaStatus(ama),
    postOpensAt: ama => postOpensAt(ama),
    postClosesAt: ama => postClosesAt(ama),
    questions: (ama, args, ctx) => amaCount(ctx, ama, 'questions'),
    answered: (ama, args, ctx) => amaCount(ctx, ama, 'answered'),
    hosts: async (ama, args, { userLoader, models }) => {
      if (userLoader) return (await userLoader.loadMany(ama.hostIds)).filter(u => u && !(u instanceof Error))
      return models.user.findMany({ where: { id: { in: ama.hostIds } } })
    },
    item: async (ama, args, { me, models }) => ama.itemId ? getItem(ama, { id: ama.itemId }, { me, models }) : null,
    meIsHost: (ama, args, { me }) => !!me && ama.hostIds.includes(Number(me.id)),
    meReminded: async (ama, args, { me, models }) => {
      if (!me) return false
      return !!(await models.amaReminder.findUnique({ where: { amaId_userId: { amaId: ama.id, userId: me.id } } }))
    }
  },

  Item: {
    ama: async (item, args, ctx) => item.parentId == null ? await amaForThread(ctx, item) : null,
    amaHost: async (item, args, ctx) => await isAmaHostItem(ctx, item),
    amaAnswered: async (item, args, ctx) => await isAnsweredQuestion(ctx, item)
  }
}
