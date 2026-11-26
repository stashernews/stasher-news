import { gql } from 'graphql-tag'

export default gql`
  enum AdminGiftAction { ISSUE CLOSE CANCEL DELETE REVOKE ADD_RECIPIENTS }
  type AdminGiftCampaign {
    id: Int!, slug: String!, name: String!, message: String!
    "DRAFT, SCHEDULED, OPEN, CLOSED or CANCELLED"
    status: String!
    claimableAt: String!, remindAt: String, remindedAt: String, expiresAt: String!
    closedEarly: Boolean!, issuedAt: String
    rule: String!
    "the rule's inputs as a JSON object"
    ruleParams: String!
    maxPeriod: String!, choices: [String!]!
    issued: Int!, claimed: Int!, extended: Int!, newTurfs: Int!, revoked: Int!
    "piconeros of turf fees waived by claimed gifts"
    waived: String!
    "fields the current status allows editing"
    editable: [String!]!
    "lowercase action names the current status allows"
    actions: [String!]!
  }
  type AdminGiftRecipient {
    id: Int!, userId: Int!, name: String!, billingType: String!, ownerTier: String
    state: String!, choice: String, subName: String, redeemedAt: String, revokedAt: String
  }
  type AdminGiftRecipientPage { rows: [AdminGiftRecipient!]!, nextAfter: Int }
  type AdminGiftRuleParam { key: String!, label: String!, type: String! }
  type AdminGiftRule { id: String!, label: String!, canAddRecipients: Boolean!, params: [AdminGiftRuleParam!]! }
  type AdminGiftPreview {
    errors: [String!]!, warnings: [String!]!
    recipients: Int!, monthly: Int!, yearly: Int!, lifetime: Int!
    waived: String!
  }
  input AdminGiftCampaignInput {
    slug: String!, name: String!, message: String!
    claimableAt: String!, remindAt: String, expiresAt: String!
    maxPeriod: String!, choices: [String!]!
    rule: String!, ruleParams: String!
  }
  type AdminGiftSaveResult {
    applyId: String!, applied: Boolean!, alertDelivered: Boolean!, error: String
    slug: String!, refused: [String!]!
  }
  type AdminGiftActionResult {
    applyId: String!, applied: Boolean!, alertDelivered: Boolean!, error: String
    warnings: [String!]!, count: Int
  }
  extend type Query {
    adminGiftCampaigns: [AdminGiftCampaign!]!
    adminGiftCampaign(slug: String!): AdminGiftCampaign
    adminGiftRecipients(slug: String!, after: Int): AdminGiftRecipientPage!
    adminGiftRules: [AdminGiftRule!]!
    adminGiftPreview(input: AdminGiftCampaignInput!): AdminGiftPreview!
  }
  extend type Mutation {
    "create: true makes a new draft and refuses an id already in use"
    adminSaveGiftCampaign(input: AdminGiftCampaignInput!, create: Boolean!, reason: String!): AdminGiftSaveResult!
    adminGiftCampaignAction(slug: String!, action: AdminGiftAction!, reason: String!, userName: String, ruleParams: String): AdminGiftActionResult!
  }
`
