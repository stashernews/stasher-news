import { gql } from '@apollo/client'

const CAMPAIGN = gql`fragment AdminGiftCampaignFields on AdminGiftCampaign {
  id slug name message status claimableAt remindAt remindedAt expiresAt closedEarly issuedAt
  rule ruleParams maxPeriod choices issued claimed extended newTurfs revoked waived editable actions
}`

export const GIFT_CAMPAIGNS = gql`${CAMPAIGN}
query AdminGiftCampaigns { adminGiftCampaigns { ...AdminGiftCampaignFields } }`
export const GIFT_CAMPAIGN = gql`${CAMPAIGN}
query AdminGiftCampaign($slug: String!) {
  adminGiftCampaign(slug: $slug) { ...AdminGiftCampaignFields }
  adminGiftRules { id label canAddRecipients params { key label type } }
}`
export const GIFT_RULES = gql`query AdminGiftRules { adminGiftRules { id label canAddRecipients params { key label type } } }`
export const GIFT_RECIPIENTS = gql`query AdminGiftRecipients($slug: String!, $after: Int) {
  adminGiftRecipients(slug: $slug, after: $after) { rows { id userId name billingType ownerTier state choice subName redeemedAt revokedAt } nextAfter }
}`
export const GIFT_PREVIEW = gql`query AdminGiftPreview($input: AdminGiftCampaignInput!) {
  adminGiftPreview(input: $input) { errors warnings recipients monthly yearly lifetime waived }
}`
export const SAVE_GIFT_CAMPAIGN = gql`mutation AdminSaveGiftCampaign($input: AdminGiftCampaignInput!, $create: Boolean!, $reason: String!) {
  adminSaveGiftCampaign(input: $input, create: $create, reason: $reason) { applyId applied alertDelivered error slug refused }
}`
export const GIFT_CAMPAIGN_ACTION = gql`mutation AdminGiftCampaignAction($slug: String!, $action: AdminGiftAction!, $reason: String!, $userName: String, $ruleParams: String) {
  adminGiftCampaignAction(slug: $slug, action: $action, reason: $reason, userName: $userName, ruleParams: $ruleParams) { applyId applied alertDelivered error warnings count }
}`
