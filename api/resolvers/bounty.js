import { randomBytes } from 'node:crypto'
import { generateBountyPaymentId } from '../monero/paymentId'
import { makeIntegratedAddress } from '../monero/integratedAddress'
import { buildMoneroUri } from '../monero/uri'
import { bountyFeePiconeros } from '../monero/bounties'
import { GqlAuthenticationError, GqlInputError } from '@/lib/error'
import { alert } from '@/lib/alert'
import { REQUIRED_CONFIRMATIONS, BOUNTY_MIN_PICONEROS } from '@/lib/constants'
import { isPendingFeeItem } from '@/lib/pay-in'

// Bounty funding: `fundBounty(postId)` mints a per-bounty
// integrated address on the BOUNTY ESCROW wallet carrying a "bn:" payment id,
// registers the lws tx-confirmation webhook, records the BountyPidMap + a
// PENDING ObservedBounty, and returns a monero: URI paying bounty + fee in one
// transaction. The webhook (pages/api/monero/webhook.js) drives
// PENDING -> DETECTED -> CONFIRMED; on CONFIRMED the Item flips to FUNDED with
// the actual on-chain amount and the platform fee is FROZEN on the Item
// (bountyFeePiconeros) so dispositions settle exactly that fee out of escrow —
// funding never books hot-wallet cash (the coins are still in escrow; see
// driveBountyFunding).

// Resolve the bounty escrow MoneroAccount (label 'bounty_escrow').
async function getBountyEscrowAccount (models) {
  const net = (process.env.MONERO_NETWORK || 'stagenet').toUpperCase()
  return models.moneroAccount.findFirst({ where: { label: 'bounty_escrow', network: net }, orderBy: { id: 'asc' } })
}

// Quote only the remainder. A detected payment covering the quote needs
// confirmation, not another transfer.
function buildFundingInfo ({ item, config, address }, paymentId, receivedPiconeros = 0n) {
  const { integratedAddress } = makeIntegratedAddress(address, paymentId)
  const feePiconeros = bountyFeePiconeros(item.bountyPiconeros, config)
  const expectedPiconeros = item.bountyPiconeros + feePiconeros
  const remaining = expectedPiconeros - receivedPiconeros
  const uri = remaining > 0n
    ? buildMoneroUri(
      [{ address: integratedAddress, amount: remaining }],
      { description: `bounty on "${item.title ?? ''}" via StasherNews` }
    )
    : null
  return { integratedAddress, paymentId, uri, feePiconeros, receivedPiconeros, expectedPiconeros }
}

// Core funding logic (testable without GraphQL context). The payer MUST have a
// registered wallet: reclaim attribution repays the funding to the
// wallet owner, so an unattributed funding could not be reclaimed.
export async function initiateBountyFundingCore ({ postId, models, monero, me }) {
  const id = Number(postId)
  const item = await models.item.findUnique({ where: { id } })
  if (!item || item.deletedAt) throw new GqlInputError('post not found')
  // Only the bounty author may fund it: the payment lands in escrow and every
  // disposition pays the AUTHOR, so a stranger's funding could never be
  // recovered — and a second funder's CONFIRMED would overwrite
  // bountyPiconeros, orphaning the first payment in escrow.
  if (me && item.userId !== me.id) throw new GqlInputError('only the bounty author can fund it')
  if (item.bountyStatus !== 'UNFUNDED' && item.bountyStatus !== 'PENDING_FUNDING') {
    throw new GqlInputError('bounty is already funded or being funded')
  }
  if (!me) throw new GqlAuthenticationError()
  if (isPendingFeeItem(item)) throw new GqlInputError('pay the posting fee first')

  const config = await models.platformFeeConfig.findUnique({ where: { id: 1 } })
  if (!config) throw new GqlInputError('fee config not initialized')
  if (item.bountyPiconeros < BOUNTY_MIN_PICONEROS) {
    throw new GqlInputError(`bounty below minimum (${BOUNTY_MIN_PICONEROS} piconeros)`)
  }

  const escrow = await getBountyEscrowAccount(models)
  if (!escrow) throw new GqlInputError('bounty escrow wallet not registered')

  const payer = await models.moneroAccount.findFirst({ where: { ownerUserId: me.id } })
  if (!payer) throw new GqlInputError('you must attach a wallet to fund a bounty')
  const quoteTerms = { item, config, address: escrow.address }

  // Re-entry: the user closed the funding view before paying and is coming back
  // via the post page. Both resume cases reuse the original integrated
  // address and payment id (a fresh pid
  // would strand the first webhook on a payment id nobody will ever fund). No
  // new pid map, ObservedBounty, or webhook is created in either case.
  //   1. A LIVE (unconsumed, unexpired) BountyPidMap for this post + payer —
  //      the payment has not been observed yet, so the webhook registered at
  //      the first mint still watches this payment id. A PENDING ObservedBounty
  //      always coexists with an unconsumed pid map, so this lookup covers
  //      every PENDING resume — a PENDING row left behind an EXPIRED map (the
  //      webhook's expiresAt guard rejects late arrivals) carries a stale pid
  //      that can never be resumed and must not block a fresh mint.
  //   2. A DETECTED ObservedBounty for this post + payer — the pid map was
  //      CONSUMED at webhook DETECTED, so the payment already landed and is
  //      awaiting REQUIRED_CONFIRMATIONS. Re-minting here would let the author
  //      pay twice for one bounty (escrow overfunded, bountyPiconeros
  //      overwritten by the later confirm).
  // Only when neither a live pid map nor a DETECTED observation exists (truly
  // stale: 24h pid expiry with no payment) does the branch fall through to the
  // fresh-initiation path below; the item stays PENDING_FUNDING either way.
  if (item.bountyStatus === 'PENDING_FUNDING') {
    const live = await models.bountyPidMap.findFirst({
      where: { postId: id, userId: me.id, consumedAt: null, expiresAt: { gt: new Date() } }
    })
    if (live) return buildFundingInfo(quoteTerms, live.paymentId)

    const inflight = await models.observedBounty.findFirst({
      where: { postId: id, payerId: me.id, state: 'DETECTED' },
      orderBy: { id: 'desc' }
    })
    if (inflight) return buildFundingInfo(quoteTerms, inflight.paymentId, inflight.piconeros)
  }

  // (BountyPidMap.nonce is a signed Postgres int8: the right shift keeps the
  // value at most 2^63 − 1 so Prisma can persist it. A raw BigInt('0x'+hex)
  // overflows half the time.)
  const nonce = randomBytes(8).readBigUInt64BE() >> 1n
  const paymentId = generateBountyPaymentId(id, nonce)

  const webhook = await monero.addWebhook({
    type: 'tx-confirmation',
    url: process.env.LWS_WEBHOOK_URL,
    address: escrow.address,
    paymentId,
    token: process.env.LWS_WEBHOOK_TOKEN || '',
    confirmations: REQUIRED_CONFIRMATIONS
  })

  await models.$transaction(async (tx) => {
    await tx.bountyPidMap.create({
      data: { paymentId, postId: id, nonce, userId: me.id, expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) }
    })
    await tx.observedBounty.create({
      data: {
        txHash: 'pending-' + paymentId,
        postId: id,
        payerId: me.id,
        recipientAccountId: escrow.id,
        paymentId,
        piconeros: item.bountyPiconeros,
        height: null,
        state: 'PENDING',
        webhookEventId: webhook.event_id || null
      }
    })
    await tx.item.update({
      where: { id },
      data: { bountyStatus: 'PENDING_FUNDING' }
    })
  })

  return buildFundingInfo(quoteTerms, paymentId)
}

async function assertBountyStatus (models, itemId, expected, label) {
  const item = await models.item.findUnique({ where: { id: Number(itemId) } })
  if (!item) throw new GqlInputError('item not found')
  if (item.bountyStatus !== expected) {
    throw new GqlInputError(`bounty must be ${label} (current: ${item.bountyStatus})`)
  }
  return item
}

// Disposition fee = the fee FROZEN on the Item at funding confirmation
// (bountyFeePiconeros, written once by the FUNDED flip). The fee piconeros stay
// in escrow with the bounty, so settling the frozen fee makes payout total =
// escrow received and the signer zeroes the escrow exactly for every funded
// bounty. Never recompute from config: f(booked) is a fee on a fee and never
// equals the booked fee, so it leaves a residual orphaned in escrow (e.g. 5227:
// booked fee 0.0024 but f(0.0096) = 0.00192 → 0.00048 stuck). NULL means the
// terms are UNKNOWN (legacy or hand-seeded item), never zero: fail closed,
// alert for reconciliation, and refuse the disposition.
export async function bookedBountyFeePiconeros (models, itemId) {
  const row = await models.item.findUnique({ where: { id: itemId }, select: { bountyFeePiconeros: true } })
  if (row?.bountyFeePiconeros == null) {
    alert('critical', 'missing frozen bounty fee', `bounty item ${itemId}: frozen fee unknown; disposition refused`,
      { dedupeKey: `bounty-missing-frozen-fee-${itemId}` })
    throw new GqlInputError('frozen bounty fee is unknown; reconciliation required')
  }
  return row.bountyFeePiconeros
}

export default {
  Mutation: {
    fundBounty: async (parent, { postId }, { me, models, monero }) => {
      return initiateBountyFundingCore({ postId, models, monero, me })
    },

    // Award the bounty to the author of a descendant comment. The winner MUST
    // have a registered wallet (on-chain payout). Status flips to AWARDED at
    // queue time so a concurrent second award can't double-queue.
    payBounty: async (parent, { id, winnerCommentId }, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      const item = await assertBountyStatus(models, id, 'FUNDED', 'funded')
      if (item.userId !== me.id) throw new GqlInputError('only the bounty author can award it')
      const winner = await models.item.findUnique({ where: { id: Number(winnerCommentId) } })
      if (!winner || winner.id === item.id || winner.rootId !== (item.rootId ?? item.id)) {
        throw new GqlInputError('award target must be a comment on this bounty post')
      }
      // No self-awards and no awards on deleted comments (upstream precedent:
      // 'cannot pay bounty to yourself' + 'item is deleted').
      if (winner.userId === me.id) throw new GqlInputError('you cannot award your own comment')
      if (winner.deletedAt) throw new GqlInputError('award target comment was deleted')
      const winnerAccount = await models.moneroAccount.findFirst({ where: { ownerUserId: winner.userId } })
      if (!winnerAccount) throw new GqlInputError('the winner must attach a wallet to receive the bounty')

      return await models.$transaction(async (tx) => {
        const claimed = await tx.$queryRaw`
          UPDATE "Item" SET "bountyStatus" = 'AWARDED', "bountyWinnerCommentId" = ${winner.id}::int
          WHERE id = ${item.id}::int AND "bountyStatus" = 'FUNDED'
          RETURNING id::int AS id`
        if (!claimed || claimed.length === 0) {
          throw new GqlInputError('bounty is no longer available to award')
        }
        const feePiconeros = await bookedBountyFeePiconeros(tx, item.id)
        await tx.item.update({
          where: { id: winner.id },
          data: { bountyAwardedAt: new Date() }
        })
        return tx.bountyPayment.create({
          data: {
            itemId: item.id,
            winnerUserId: winner.userId,
            piconeros: item.bountyPiconeros,
            kind: 'AWARD',
            state: 'QUEUED',
            recipientAddress: winnerAccount.address,
            feePiconeros
          }
        })
      })
    },

    // Reclaim (expired only): escrow -> author.
    reclaimBounty: async (parent, { id }, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      const item = await assertBountyStatus(models, id, 'EXPIRED', 'expired')
      if (item.userId !== me.id) throw new GqlInputError('only the bounty author can reclaim')
      const authorAccount = await models.moneroAccount.findFirst({ where: { ownerUserId: me.id } })
      if (!authorAccount) throw new GqlInputError('attach a wallet to reclaim the bounty')
      return await models.$transaction(async (tx) => {
        const claimed = await tx.$queryRaw`
          UPDATE "Item" SET "bountyStatus" = 'REFUNDED'
          WHERE id = ${item.id}::int AND "bountyStatus" = 'EXPIRED'
          RETURNING id::int AS id`
        if (!claimed || claimed.length === 0) throw new GqlInputError('bounty is no longer reclaimable')
        const feePiconeros = await bookedBountyFeePiconeros(tx, item.id)
        return tx.bountyPayment.create({
          data: {
            itemId: item.id,
            winnerUserId: me.id,
            piconeros: item.bountyPiconeros,
            kind: 'RECLAIM',
            state: 'QUEUED',
            recipientAddress: authorAccount.address,
            feePiconeros
          }
        })
      })
    },

    // Rollover (expired only): full escrow balance -> rewards pool.
    rolloverBounty: async (parent, { id }, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      const item = await assertBountyStatus(models, id, 'EXPIRED', 'expired')
      if (item.userId !== me.id) throw new GqlInputError('only the bounty author can roll over')
      return await models.$transaction(async (tx) => {
        const claimed = await tx.$queryRaw`
          UPDATE "Item" SET "bountyStatus" = 'ROLLED_OVER'
          WHERE id = ${item.id}::int AND "bountyStatus" = 'EXPIRED'
          RETURNING id::int AS id`
        if (!claimed || claimed.length === 0) throw new GqlInputError('bounty is no longer available to roll over')
        // Full escrow balance = booked bounty + frozen fee (= the funding
        // observed amount), so the escrow zeroes exactly.
        const feePiconeros = await bookedBountyFeePiconeros(tx, item.id)
        return tx.bountyPayment.create({
          data: {
            itemId: item.id,
            winnerUserId: me.id,
            piconeros: item.bountyPiconeros + feePiconeros,
            kind: 'ROLLOVER',
            state: 'QUEUED',
            recipientAddress: process.env.PLATFORM_REWARDS_ADDRESS,
            feePiconeros: 0n
          }
        })
      })
    }
  },
  Item: {
    bountyFundingQuote: async (item, { paymentId }, { models, me }) => {
      if (!me || me.id !== item.userId || item.deletedAt || isPendingFeeItem(item) || item.bountyStatus !== 'PENDING_FUNDING') return null

      const map = await models.bountyPidMap.findUnique({ where: { paymentId } })
      if (map?.postId !== item.id || map.userId !== me.id) return null

      const attempt = await models.observedBounty.findFirst({
        where: { postId: item.id, payerId: me.id, paymentId },
        include: { recipientAccount: { select: { address: true } } }
      })
      if (!attempt) return null
      const unpaid = attempt.state === 'PENDING' && !map.consumedAt && map.expiresAt > new Date()
      // The parent item read may have raced settlement. Keep the QR hidden
      // until the next status read observes FUNDED.
      const confirmed = attempt.state === 'CONFIRMED'
      if (!unpaid && attempt.state !== 'DETECTED' && !confirmed) return null

      const config = await models.platformFeeConfig.findUnique({ where: { id: 1 } })
      if (!config) throw new GqlInputError('fee config not initialized')
      const quote = buildFundingInfo({ item, config, address: attempt.recipientAccount.address }, paymentId, unpaid ? 0n : attempt.piconeros)
      return confirmed ? { ...quote, uri: null } : quote
    },

    // Award indication: one join per bounty post (post pages only —
    // the fragment places this field on the post, never on feed items).
    bountyWinnerName: async (item, args, { models }) => {
      if (!item.bountyWinnerCommentId) return null
      const winner = await models.item.findUnique({
        where: { id: item.bountyWinnerCommentId },
        include: { user: { select: { name: true } } }
      })
      return winner?.user?.name ?? null
    }
  }
}
