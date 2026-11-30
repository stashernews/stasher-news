import { Prisma } from '@prisma/client'
import { deleteItemByAuthor } from '@/lib/item'

export async function deleteItem ({ data: { id }, models }) {
  await deleteItemByAuthor({ models, id, dbNull: Prisma.DbNull })
}
