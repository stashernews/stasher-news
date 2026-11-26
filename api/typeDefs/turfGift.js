import { gql } from 'graphql-tag'

export default gql`
  extend type Query {
    turfGifts: [TurfGift!]!
  }

  extend type Mutation {
    claimTurfGift(giftId: ID!, choice: TurfGiftChoice!, subName: String,
      name: String, desc: String,
      postsPiconerosFilter: BigInt,
      postPremiumPiconeros: BigInt,
      commentPremiumPiconeros: BigInt,
      postTypes: [String!],
      billingAutoRenew: Boolean,
      nsfw: Boolean): TurfGift!
  }

  enum TurfGiftChoice {
    EXTEND
    NEW_TURF
  }

  enum TurfGiftState {
    CLAIMABLE
    CLAIMED
    EXPIRED
    REVOKED
  }

  type TurfGiftCampaign {
    name: String!
    message: String!
    claimableAt: Date!
    expiresAt: Date!
    choices: [TurfGiftChoice!]!
  }

  type TurfGiftExtendable {
    name: String!
    billingType: String!
    billPaidUntil: Date
    extendedUntil: Date!
  }

  type TurfGift {
    id: ID!
    state: TurfGiftState!
    billingType: String!
    ownerTier: String
    campaign: TurfGiftCampaign!
    redeemedAt: Date
    choice: TurfGiftChoice
    subName: String
    "the price of one period after a gifted new turf's free period ends"
    periodFeePiconeros: BigInt!
    "turfs this gift can extend right now (claimable gifts only)"
    extendable: [TurfGiftExtendable!]!
    "turfs the user owns that can't take this gift, with the reason"
    unextendable: [TurfGiftUnextendable!]!
  }

  type TurfGiftUnextendable {
    name: String!
    reason: String!
  }
`
