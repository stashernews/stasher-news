import { getSiteSettings } from '@/lib/siteSettings'
import { getCachedPlatformFeeConfig } from '@/api/monero/postingFee'
import { isOnionOriginUrl } from '@/lib/safe-url'
import { isAuthProviderEnabled } from '@/lib/authProviderEnv'
import { DEFAULT_MIN_TIP_PICONEROS } from '@/lib/constants'
import { DOWNVOTE_DEFAULT_PICONEROS } from '@/lib/downvote'
import { MAX_TURF_PREMIUM_PICONEROS } from '@/lib/turfPremium'

export default {
  Query: {
    siteSettings: async (_parent, _args, { models }) => {
      const [settings, fees] = await Promise.all([getSiteSettings(models), getCachedPlatformFeeConfig(models)])
      const keys = [
        'maxItemTurfs', 'itemEditSeconds', 'homepagePostsFilterPiconeros',
        'defaultPostsFilterPiconeros', 'defaultCommentsFilterPiconeros',
        'anonPostFeeMultiplier', 'anonCommentFeeMultiplier', 'itemSpamIntervalMinutes',
        'spamEscalationNumerator', 'spamEscalationDenominator'
      ]
      const onionHost = process.env.ONION_HOST?.trim().toLowerCase()
      return {
        ...Object.fromEntries(keys.map(key => [key, settings[key]])),
        onionHost: isOnionOriginUrl(`http://${onionHost}`, onionHost) ? onionHost : null,
        nostrEnabled: isAuthProviderEnabled('nostr'),
        postingFeeFloorPiconeros: fees?.postingFeeFloorPiconeros ?? 1000000000n,
        commentFeePiconeros: fees?.commentFeePiconeros ?? 600000000n,
        maxTurfPremiumPiconeros: fees?.maxTurfPremiumPiconeros ?? MAX_TURF_PREMIUM_PICONEROS,
        minTipPiconeros: fees?.minTipPiconeros ?? BigInt(DEFAULT_MIN_TIP_PICONEROS),
        downvoteMinPiconeros: fees?.downvoteMinPiconeros ?? 100000000n,
        defaultDownvotePiconeros: fees?.defaultDownvotePiconeros ?? BigInt(DOWNVOTE_DEFAULT_PICONEROS)
      }
    }
  }
}
