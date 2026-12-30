import { gql } from '@apollo/client'

export const SITE_SETTINGS = gql`
  query SiteSettings {
    siteSettings {
      onionHost
      nostrEnabled
      maxItemTurfs itemEditSeconds homepagePostsFilterPiconeros
      defaultPostsFilterPiconeros defaultCommentsFilterPiconeros
      anonPostFeeMultiplier anonCommentFeeMultiplier
      postingFeeFloorPiconeros commentFeePiconeros maxTurfPremiumPiconeros
      minTipPiconeros downvoteMinPiconeros defaultDownvotePiconeros
      itemSpamIntervalMinutes spamEscalationNumerator spamEscalationDenominator
    }
  }
`
