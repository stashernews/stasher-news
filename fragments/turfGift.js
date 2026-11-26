import { gql } from '@apollo/client'

export const TURF_GIFT_FIELDS = gql`
  fragment TurfGiftFields on TurfGift {
    id
    state
    billingType
    ownerTier
    redeemedAt
    choice
    subName
    periodFeePiconeros
    campaign {
      name
      message
      claimableAt
      expiresAt
      choices
    }
  }`

export const TURF_GIFTS = gql`
  ${TURF_GIFT_FIELDS}
  query TurfGifts {
    turfGifts {
      ...TurfGiftFields
      extendable {
        name
        billingType
        billPaidUntil
        extendedUntil
      }
      unextendable {
        name
        reason
      }
    }
  }`

export const CLAIM_TURF_GIFT = gql`
  ${TURF_GIFT_FIELDS}
  mutation claimTurfGift($giftId: ID!, $choice: TurfGiftChoice!, $subName: String,
    $name: String, $desc: String, $postsPiconerosFilter: BigInt,
    $postPremiumPiconeros: BigInt, $commentPremiumPiconeros: BigInt,
    $postTypes: [String!], $billingAutoRenew: Boolean, $nsfw: Boolean) {
    claimTurfGift(giftId: $giftId, choice: $choice, subName: $subName,
      name: $name, desc: $desc, postsPiconerosFilter: $postsPiconerosFilter,
      postPremiumPiconeros: $postPremiumPiconeros, commentPremiumPiconeros: $commentPremiumPiconeros,
      postTypes: $postTypes, billingAutoRenew: $billingAutoRenew, nsfw: $nsfw) {
      ...TurfGiftFields
    }
  }`
