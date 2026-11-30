/* eslint-env jest */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
afterAll(() => prisma.$disconnect())

// Thrown after the refusal was asserted so the transaction always ends in a
// rollback, whether the insert was refused or not.
const rollback = new Error('rolled back after the refusal was asserted')

test('the database refuses a non-positive upload size', async () => {
  // The insert never outlives the test: on a database without the constraint
  // it would succeed, and an unrolled statement would leave the row behind.
  await expect(prisma.$transaction(async tx => {
    await expect(tx.$executeRawUnsafe(
      'INSERT INTO "Upload" (type, size, "userId", paid) VALUES (\'image/png\', -1, 27, false)'
    )).rejects.toThrow('Upload_size_positive')
    throw rollback
  })).rejects.toBe(rollback)
  await expect(prisma.upload.count({ where: { size: { lte: 0 } } })).resolves.toBe(0)
})
