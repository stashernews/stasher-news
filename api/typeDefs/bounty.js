import { gql } from 'graphql-tag'

// Bounty funding typeDefs: the funding mutation +
// BountyFunding result type + the Item funding-status fields, plus the award /
// reclaim / rollover mutations and the BountyPayment payout type (a duplicate
// `type BountyPayment` already exists in
// api/typeDefs/notifications.js as a Notification union member).
export default gql`
  extend type Mutation {
    fundBounty(postId: ID!): BountyFunding!
    payBounty(id: ID!, winnerCommentId: ID!): BountyPayment!
    reclaimBounty(id: ID!): BountyPayment!
    rolloverBounty(id: ID!): BountyPayment!
  }

  type BountyFunding {
    "Null when no additional payment is due."
    uri: String
    integratedAddress: String!
    paymentId: String!
    feePiconeros: BigInt!
    receivedPiconeros: BigInt!
    expectedPiconeros: BigInt!
  }

  extend type Item {
    bountyStatus: BountyStatus!
    "Author-only quote for an existing funding attempt; never creates an invoice."
    bountyFundingQuote(paymentId: String!): BountyFunding
    bountyPiconeros: BigInt!
    bountyAwardedAt: Date
    bountyWinnerCommentId: Int
    bountyWinnerName: String
  }

  extend type BountyPayment {
    itemId: Int
    winnerUserId: Int
    piconeros: BigInt
    kind: BountyPayoutKind
    state: BountyPayoutState
    txHash: String
    createdAt: Date
  }

  enum BountyPayoutKind {
    AWARD
    RECLAIM
    ROLLOVER
  }

  enum BountyPayoutState {
    QUEUED
    SENT
    CONFIRMED
    FAILED
  }

  enum BountyStatus {
    UNFUNDED
    PENDING_FUNDING
    DETECTED
    FUNDED
    EXPIRED
    AWARDED
    REFUNDED
    ROLLED_OVER
  }
`
