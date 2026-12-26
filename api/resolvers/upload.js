import { USER_ID, IMAGE_PIXELS_MAX, UPLOAD_SIZE_MAX, UPLOAD_SIZE_MAX_AVATAR, UPLOAD_FREE_BYTES_MAX, UPLOAD_FEE_PICONEROS, UPLOAD_TYPES_ALLOW, AWS_S3_URL_REGEXP, AVATAR_TYPES_ALLOW, PUBLIC_MEDIA_URL, DOMAIN_BETA_IDS } from '@/lib/constants'
import { createPresignedPost } from '@/api/s3'
import { GqlAuthenticationError, GqlAuthorizationError, GqlInputError } from '@/lib/error'
import { limitSubject, subjectRateLimit } from '@/lib/limit-subject'
import { clientIp } from '@/lib/client-ip'
import { assertUploadQuota } from '@/lib/upload-quota'
import { Prisma } from '@prisma/client'

export default {
  Query: {
    uploadFees: async (parent, { s3Keys }, { models, me }) => {
      const fees = await uploadFees(s3Keys, { models, me })
      // GraphQL doesn't support bigint
      return {
        totalFees: Number(fees.totalFees),
        totalFeesPiconeros: Number(fees.totalFeesPiconeros),
        uploadFees: Number(fees.uploadFees),
        uploadFeesPiconeros: Number(fees.uploadFeesPiconeros),
        nUnpaid: Number(fees.nUnpaid),
        bytesUnpaid: Number(fees.bytesUnpaid),
        bytes24h: Number(fees.bytes24h)
      }
    }
  },
  Mutation: {
    getSignedPOST: async (parent, { type, size, width, height, avatar, subName }, { models, me, headers }) => {
      if (!me) {
        const rl = subjectRateLimit({
          name: 'upload',
          subject: limitSubject({ me, headers }),
          limit: 20,
          onionLimit: Number(process.env.UPLOAD_RATE_LIMIT_ONION) || 200,
          windowMs: 60 * 60_000
        })
        if (!rl.allowed) throw new GqlInputError('upload rate limit exceeded, try again later')
      }

      if (UPLOAD_TYPES_ALLOW.indexOf(type) === -1) {
        throw new GqlInputError(`upload must be ${UPLOAD_TYPES_ALLOW.map(t => t.replace(/^(image|video)\//, '')).join(', ')}`)
      }

      if (size > UPLOAD_SIZE_MAX) {
        throw new GqlInputError(`upload must be less than ${UPLOAD_SIZE_MAX / (1024 ** 2)} megabytes`)
      }

      // size is summed by the unpaid-upload quota and the draft media cap:
      // a non-positive value would create capacity, not consume it.
      if (!Number.isInteger(size) || size < 1) {
        throw new GqlInputError('upload size must be a positive integer')
      }

      // dimensions are metadata only, but never negative
      if (width < 0 || height < 0) {
        throw new GqlInputError('image dimensions must not be negative')
      }

      // free uploads: avatars are bound to the caller's photoId, sub assets to a sub they own.
      const isFreeAsset = avatar || subName
      if (isFreeAsset) {
        const assetType = subName ? 'territory asset' : 'avatar'
        if (AVATAR_TYPES_ALLOW.indexOf(type) === -1) {
          throw new GqlInputError(`${assetType} must be ${AVATAR_TYPES_ALLOW.map(t => t.replace('image/', '')).join(', ')}`)
        }

        if (size > UPLOAD_SIZE_MAX_AVATAR) {
          throw new GqlInputError(`${assetType} must be less than ${UPLOAD_SIZE_MAX_AVATAR / (1024 ** 2)} megabytes`)
        }
      }

      // width and height is 0 for videos
      if (width * height > IMAGE_PIXELS_MAX) {
        throw new GqlInputError(`image must be less than ${IMAGE_PIXELS_MAX} pixels`)
      }

      // Free assets (avatars / territory branding) are created paid = true and
      // are separately size-capped, so they must never be blocked by unrelated
      // unpaid bytes.
      const ip = clientIp(headers)
      const { ipHash } = isFreeAsset
        ? { ipHash: null }
        : await assertUploadQuota({ models, me, ip, size })

      const fileParams = {
        type,
        size,
        width,
        height,
        userId: me?.id || USER_ID.anon,
        paid: false,
        ipHash: me ? null : ipHash
      }

      if (isFreeAsset) {
        if (!me) throw new GqlAuthenticationError()
        if (subName) await assertCanUploadSubAsset({ me, subName, models })
        fileParams.paid = true
      }

      const upload = await models.upload.create({ data: { ...fileParams } })
      // headers make the POST url mirror-aware: same-origin on the onion
      // mirror instead of cross-origin to the public origin
      return createPresignedPost({ key: String(upload.id), type, size, headers })
    }
  }
}

// mirrors the trust boundary enforced by `upsertSubBranding` so the free
// upload path can't be used outside of legitimate territory branding flows.
async function assertCanUploadSubAsset ({ me, subName, models }) {
  if (!DOMAIN_BETA_IDS.includes(Number(me.id))) {
    throw new GqlAuthorizationError('not allowed')
  }

  const sub = await models.sub.findUnique({
    where: { name: subName },
    select: { userId: true, domain: { select: { subName: true } } }
  })

  if (!sub) throw new GqlInputError('sub not found')
  if (Number(sub.userId) !== Number(me.id)) {
    throw new GqlAuthorizationError('you do not own this sub')
  }
  if (!sub.domain) throw new GqlInputError('requires a custom domain')
}

export function uploadIdsFromText (text) {
  if (!text) return []
  return [...new Set([...text.matchAll(AWS_S3_URL_REGEXP)].map(m => Number(m[1])))]
}

// Turf descriptions have no upload-fee path: >10MB media is rejected outright.
// Called from every desc-bearing territory getInitial BEFORE any fee-subaddress
// draw, so a rejected save can never strand an ASSIGNED subaddress.
export async function assertUploadsWithinFreeSize (uploadIds, { models }) {
  if (!uploadIds?.length) return
  const oversized = await models.upload.findFirst({
    where: { id: { in: uploadIds }, size: { gt: UPLOAD_FREE_BYTES_MAX } },
    select: { id: true }
  })
  if (oversized) {
    throw new GqlInputError(`territory descriptions cannot include uploads over ${UPLOAD_FREE_BYTES_MAX / (1024 ** 2)} megabytes`)
  }
}

// A profile photo or a job logo must be an upload the caller created through
// the free avatar path (getSignedPOST with avatar: true): their own, an image,
// within the avatar size cap and already marked paid. Pins are never swept and
// carry no upload fee, so nothing else may be pinned.
// The lookup is shared with the deferred-edit apply (api/payIn/types/
// itemUpdate.js), which runs long after the resolver's own check.
export const ownedAvatarUploadWhere = (uploadId, userId) => ({
  id: Number(uploadId),
  userId: Number(userId),
  paid: true,
  type: { in: AVATAR_TYPES_ALLOW },
  size: { lte: UPLOAD_SIZE_MAX_AVATAR }
})

// The id of an upload a caller may pin, or null for anything that cannot be
// one. Upload.id is a 32-bit integer column, so anything but a positive 32-bit
// integer is the caller's mistake: handed to Prisma it is a wasted lookup or
// a validation error (an internal error for the client). Shared by the
// resolver check and the deferred-edit apply.
export function parseUploadId (value) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 && n <= 0x7fffffff ? n : null
}

export async function assertOwnedAvatarUpload (uploadId, { models, me }) {
  const message = `must be one of your image uploads of at most ${UPLOAD_SIZE_MAX_AVATAR / (1024 ** 2)} megabytes`
  // refuse an id that cannot name an upload before the lookup
  const n = parseUploadId(uploadId)
  if (n === null) {
    throw new GqlInputError(message)
  }
  const upload = await models.upload.findFirst({
    where: ownedAvatarUploadWhere(n, me.id),
    select: { id: true }
  })
  if (!upload) {
    throw new GqlInputError(message)
  }
}

export async function uploadFees (s3Keys, { models, me }) {
  const userId = me?.id ?? USER_ID.anon

  if (!s3Keys || s3Keys.length === 0) {
    return {
      bytes24h: 0n,
      chargedUploadIds: [],
      bytesUnpaid: 0n,
      nUnpaid: 0n,
      uploadFees: 0n,
      uploadFeesPiconeros: 0n,
      totalFees: 0n,
      totalFeesPiconeros: 0n
    }
  }

  const [{ bytesUnpaid, nUnpaid, totalFeesPiconeros, chargedUploadIds }] = await models.$queryRaw`
    SELECT
      ARRAY_AGG(id) FILTER (WHERE NOT paid AND (size > ${UPLOAD_FREE_BYTES_MAX}::INTEGER OR ${userId} = ${USER_ID.anon})) AS "chargedUploadIds",
      COALESCE(SUM(GREATEST(size, 0)) FILTER (WHERE paid = 'f' AND id IN (${Prisma.join(s3Keys)})), 0)::BIGINT AS "bytesUnpaid",
      COALESCE(COUNT(id) FILTER (WHERE paid = 'f' AND id IN (${Prisma.join(s3Keys)}) AND (size > ${UPLOAD_FREE_BYTES_MAX}::INTEGER OR ${userId} = ${USER_ID.anon})), 0)::BIGINT AS "nUnpaid",
      COALESCE(SUM(
        CASE
          WHEN GREATEST(size, 0) > ${UPLOAD_FREE_BYTES_MAX}::INTEGER
            THEN ${UPLOAD_FEE_PICONEROS} * (GREATEST(size, 0) / ${UPLOAD_FREE_BYTES_MAX}::INTEGER)::BIGINT
          WHEN ${userId} = ${USER_ID.anon} THEN ${UPLOAD_FEE_PICONEROS}
          ELSE 0::BIGINT
        END
      ) FILTER (WHERE paid = 'f' AND id IN (${Prisma.join(s3Keys)})), 0)::BIGINT AS "totalFeesPiconeros"
    FROM "Upload"
    WHERE "Upload"."userId" = ${userId}
      AND id IN (${Prisma.join(s3Keys)})`

  const uploadFeesPiconeros = totalFeesPiconeros
  const uploadFees = Number(totalFeesPiconeros)
  const totalFees = Number(totalFeesPiconeros)

  return {
    bytes24h: 0n,
    chargedUploadIds: chargedUploadIds ?? [],
    bytesUnpaid,
    nUnpaid,
    uploadFees,
    uploadFeesPiconeros,
    totalFees,
    totalFeesPiconeros
  }
}

export async function throwOnExpiredUploads (uploadIds, { tx }) {
  if (uploadIds.length === 0) return

  const existingUploads = await tx.upload.findMany({
    where: { id: { in: uploadIds } },
    select: { id: true }
  })

  const existingIds = new Set(existingUploads.map(upload => upload.id))
  const deletedIds = uploadIds.filter(id => !existingIds.has(id))

  if (deletedIds.length > 0) {
    throw new GqlInputError(`upload(s) ${deletedIds.map(id => `${PUBLIC_MEDIA_URL}/${id}`).join(', ')} are expired, consider reuploading.`)
  }
}
