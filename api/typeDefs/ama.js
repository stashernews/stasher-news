import { gql } from 'graphql-tag'

export default gql`
  enum AmaWhen { LIVE UPCOMING }

  type Ama {
    id: ID!
    title: String!
    "WAITING (for the host's post), OPEN (questions open), LIVE or ENDED"
    status: String!
    startsAt: Date!
    endsAt: Date!
    "hosts reply free in the thread until this time"
    freeUntil: Date!
    "a host can post the thread from this time"
    postOpensAt: Date!
    "until this time"
    postClosesAt: Date!
    proofUrl: String
    hosts: [User!]!
    itemId: Int
    item: Item
    "top-level comments by people who aren't hosts"
    questions: Int!
    "questions with a host's reply under them"
    answered: Int!
    meIsHost: Boolean!
    meReminded: Boolean!
  }

  type AmaAnswer {
    question: Item!
    answers: [Item!]!
  }

  extend type Query {
    amas(when: AmaWhen!): [Ama!]!
    ama(id: ID!): Ama
    "each answered question of an AMA thread with the hosts' replies under it"
    amaAnswers(itemId: ID!): [AmaAnswer!]!
  }

  extend type Mutation {
    "works while the AMA is announced and hasn't gone live"
    toggleAmaReminder(amaId: ID!): Ama!
  }

  extend type Item {
    "the official AMA this post is the thread of"
    ama: Ama
    "the author hosts the AMA this item's thread belongs to"
    amaHost: Boolean!
    "for a question in an AMA thread: whether a host replied under it"
    amaAnswered: Boolean
  }
`
