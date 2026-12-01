import { gql } from 'graphql-tag'

export default gql`
  enum AdminAmaAction { ISSUE CANCEL DELETE }
  type AdminAma {
    id: Int!, title: String!
    "DRAFT, WAITING, OPEN, LIVE, ENDED or CANCELLED"
    status: String!
    startsAt: String!, endsAt: String!, freeUntil: String!
    proofUrl: String, pinOnPost: Boolean!, notifyLive: Boolean!
    issuedAt: String, itemId: Int
    "host usernames"
    hosts: [String!]!
    reminders: Int!, questions: Int!, answered: Int!
    "fields the current status allows editing"
    editable: [String!]!
    "lowercase action names the current status allows"
    actions: [String!]!
    "changes whenever the AMA does; an edit sends back the one it was made from"
    version: String!
  }
  input AdminAmaInput {
    "set when editing, with the version the edit was made from"
    id: Int
    expectedVersion: String
    title: String!
    startsAt: String!, endsAt: String!, freeUntil: String
    proofUrl: String, pinOnPost: Boolean!, notifyLive: Boolean!
    hosts: [String!]!
  }
  type AdminAmaSaveResult {
    applyId: String!, applied: Boolean!, alertDelivered: Boolean!, error: String
    id: Int!, refused: [String!]!
  }
  type AdminAmaActionResult {
    applyId: String!, applied: Boolean!, alertDelivered: Boolean!, error: String
    id: Int!
  }
  extend type Query {
    adminAmas: [AdminAma!]!
    adminAma(id: Int!): AdminAma
  }
  extend type Mutation {
    "create: true makes a new draft"
    adminSaveAma(input: AdminAmaInput!, create: Boolean!, reason: String!): AdminAmaSaveResult!
    "expectedVersion: the AMA's version the operator acted on"
    adminAmaAction(id: Int!, action: AdminAmaAction!, reason: String!, expectedVersion: String!): AdminAmaActionResult!
  }
`
