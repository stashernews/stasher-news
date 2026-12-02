import { Prisma } from '@prisma/client'
import { deleteItemByAuthor } from '@/lib/item'
import { GqlInputError } from '@/lib/error'

export async function deleteItem ({ data: { id }, models }) {
  try {
    await deleteItemByAuthor({ models, id, dbNull: Prisma.DbNull })
  } catch (e) {
    // an item that can't be deleted (an official AMA post) stays up
    if (e instanceof GqlInputError) return
    throw e
  }
}
