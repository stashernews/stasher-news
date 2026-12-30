import { gql } from 'graphql-tag'

export default gql`
  extend type Query { siteSettings: PublicSiteSettings! }
  type PublicSiteSettings {
    onionHost: String
    nostrEnabled: Boolean!
    maxItemTurfs: Int!
    itemEditSeconds: Int!
    homepagePostsFilterPiconeros: BigInt!
    defaultPostsFilterPiconeros: BigInt!
    defaultCommentsFilterPiconeros: BigInt!
    anonPostFeeMultiplier: Int!
    anonCommentFeeMultiplier: Int!
    postingFeeFloorPiconeros: BigInt!
    commentFeePiconeros: BigInt!
    maxTurfPremiumPiconeros: BigInt!
    minTipPiconeros: BigInt!
    downvoteMinPiconeros: BigInt!
    defaultDownvotePiconeros: BigInt!
    itemSpamIntervalMinutes: Int!
    spamEscalationNumerator: Int!
    spamEscalationDenominator: Int!
  }
`
