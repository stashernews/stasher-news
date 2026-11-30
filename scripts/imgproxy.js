import { pathToFileURL } from 'url'
import { PrismaClient, Prisma } from '@prisma/client'
import { createImgproxyUrls } from '@/worker/imgproxy'

const prisma = new PrismaClient()

const imgProxyEnabled = process.env.NODE_ENV === 'production' ||
  (process.env.NEXT_PUBLIC_IMGPROXY_URL && process.env.IMGPROXY_SALT && process.env.IMGPROXY_KEY)

// queue size determines how many items can be processed at the same time.
// this is roughly equivalent to how many requests should be in flight.
// if queue is too large, we might run out of memory and too many requests fail due to timeouts.
const MAX_QUEUE = 1000

// Backfill Item.imgproxyUrls in id order. A deletion writer blanks the row and
// sets deletedAt (the row becomes a tombstone), so this script must never write
// to a deleted row: the page selects deletedAt: null, and each write is itself
// conditional on deletedAt: null so a row deleted while its URLs are being
// extracted is skipped (the fetch can take seconds).
export async function backfillImgproxyUrls ({ models = prisma, createUrls = createImgproxyUrls, log = console.log } = {}) {
  let cursor = 1
  try {
    while (true) {
      const r = await models.item.findMany({
        take: MAX_QUEUE,
        skip: 1, // Skip the cursor
        cursor: {
          id: cursor
        },
        where: {
          // deleted rows are sanitized tombstones: their media map is cleared
          // and must not be repopulated
          deletedAt: null,
          // items whose imgproxyUrls is NULL (never processed) or {} (processed
          // while self-hosted uploads failed the media gate — the prod-mode bug
          // fixed in worker/imgproxy.js). Empty is idempotent: re-extracting a
          // post with no URLs writes {} again.
          OR: [
            { imgproxyUrls: { equals: Prisma.AnyNull } },
            { imgproxyUrls: { equals: {} } }
          ]
        },
        orderBy: {
          id: 'asc'
        }
      })

      if (r.length === 0) {
        break
      }

      cursor = r[r.length - 1].id

      for (const { id, ...item } of r) {
        const isJob = typeof item.maxBid !== 'undefined'

        let imgproxyUrls = {}
        try {
          if (item.text) {
            imgproxyUrls = await createUrls(id, item.text, {})
          }
          if (item.url && !isJob) {
            imgproxyUrls = { ...imgproxyUrls, ...(await createUrls(id, item.url, {})) }
          }
        } catch (err) {
          log('[imgproxy] error:', err)
          // rethrow for retry
          throw err
        }

        const { count } = await models.item.updateMany({
          where: { id, deletedAt: null },
          data: { imgproxyUrls }
        })
        if (count === 0) {
          log('[imgproxy] item', id, 'was deleted during extraction; not updated')
        } else {
          log('[imgproxy] updating item', id, 'with urls', imgproxyUrls)
        }
      }
    }
  } catch (err) {
    console.error(err)
  }
}

async function main () {
  if (!imgProxyEnabled) {
    console.warn('IMGPROXY_* env vars must be set')
    process.exit(1)
  }
  await backfillImgproxyUrls()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
