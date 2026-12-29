import { gql } from 'graphql-tag'

export default gql`
  type NostrProfilePreview {
    pubkey: String!
    name: String
    displayName: String
    suggestedName: String
    suggestedNameAvailable: Boolean!
    about: String
    pictureUrl: String
    picturePreviewDataUrl: String
    nip05: String
    relays: [String!]!
  }

  type NostrNotePreview {
    noteId: String!
    kind: Int!
    pubkey: String!
    isMine: Boolean!
    createdAt: Date!
    title: String
    text: String!
    url: String
  }

  input NostrImportInput {
    name: String
    importAvatar: Boolean
    bio: String
    showProfileLink: Boolean
    claimNip05: Boolean
    relays: [String!]
  }

  type NostrImportResult {
    user: User!
    avatarImported: Boolean!
    bioImported: Boolean!
    nip05Claimed: Boolean!
    warnings: [String!]!
  }

  extend type Query {
    myNostrProfile: NostrProfilePreview
    myNostrNotes(limit: Int): [NostrNotePreview!]!
    nostrNote(reference: String!): NostrNotePreview
  }

  extend type Mutation {
    linkNostr(event: String!): AuthMethods!
    importNostrProfile(input: NostrImportInput!): NostrImportResult!
  }
`
