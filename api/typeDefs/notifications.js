import { gql } from 'graphql-tag'

export default gql`
  extend type Query {
    notifications(cursor: String, inc: String): Notifications
  }

  extend type Mutation {
    savePushSubscription(endpoint: String!, p256dh: String!, auth: String!, oldEndpoint: String, expectedUserId: Int, sendConfirmation: Boolean = true): PushSubscription
    deletePushSubscription(endpoint: String!): PushSubscription
  }

  type Votification {
    id: ID!
    earnedPiconeros: BigInt!
    item: Item!
    sortTime: Date!
  }

  type BountyPayment {
    id: ID!
    earnedPiconeros: BigInt!
    item: Item!
    sortTime: Date!
  }

  enum BulletinIconType {
    MAP
  }

  type Bulletinification {
    id: ID!
    bulletin: Bulletin
    sortTime: Date!
  }

  type Bulletin {
    title: String!
    text: String
    lexicalState: String
    html: String
    iconType: BulletinIconType
  }

  type FollowActivity {
    id: ID!
    item: Item!
    sortTime: Date!
  }

  type Reply {
    id: ID!
    item: Item!
    sortTime: Date!
  }

  type Mention {
    id: ID!
    mention: Boolean!
    item: Item!
    sortTime: Date!
  }

  type ItemMention {
    id: ID!
    item: Item!
    sortTime: Date!
  }

  type Invitification {
    id: ID!
    invite: Invite!
    sortTime: Date!
  }

  type PayInification {
    id: ID!
    payIn: PayIn!
    earnedPiconeros: BigInt!
    sortTime: Date!
    payInItem: Item
  }

  type JobChanged {
    id: ID!
    item: Item!
    sortTime: Date!
  }

  type EarnSources {
    id: ID!
    posts: BigInt!
    comments: BigInt!
    tipPosts: BigInt!
    tipComments: BigInt!
  }

  type Earn {
    id: ID!
    earnedPiconeros: BigInt!
    minSortTime: Date!
    sortTime: Date!
    sources: EarnSources
  }

  type ReferralSources {
    id: ID!
    forever: BigInt!
    oneDay: BigInt!
  }

  type ReferralReward {
    id: ID!
    earnedPiconeros: BigInt!
    sortTime: Date!
    sources: ReferralSources
  }

  type Revenue {
    id: ID!
    earnedPiconeros: BigInt!
    sortTime: Date!
    subName: String!
  }

  union ReferralSource = Item | Sub | User

  type Referral {
    id: ID!
    sortTime: Date!
    source: ReferralSource
  }

  type TurfGiftNotice {
    id: ID!
    sortTime: Date!
    "OPEN when the gift became claimable, REMINDER for the reminder"
    kind: String!
    gift: TurfGift
  }

  type AmaNotice {
    id: ID!
    sortTime: Date!
    "INVITE for a host, STARTING 15 minutes before, LIVE at the start"
    kind: String!
    ama: Ama
  }

  type SubStatus {
    id: ID!
    sub: Sub!
    sortTime: Date!
  }

  type TerritoryPost {
    id: ID!
    item: Item!
    sortTime: Date!
  }

  type TerritoryTransfer {
    id: ID!
    sub: Sub!
    sortTime: Date!
  }

  type Reminder {
    id: ID!
    item: Item!
    sortTime: Date!
  }

  type ContributorDisqualified {
    id: ID!
    sortTime: Date!
    item: Item!
    reason: String
  }

  type Flame {
    id: ID!
    sortTime: Date!
    days: Int
  }

  type NewVerified {
    id: ID!
    sortTime: Date!
  }

  type QuestComplete {
    id: ID!
    sortTime: Date!
    quest: String!
  }

  type FlameDay {
    id: ID!
    sortTime: Date!
    day: Int
    flameTier: Int
  }

  union Notification = Reply | Votification | BountyPayment | Mention
    | Invitification | Earn | JobChanged | Referral
    | FollowActivity | Revenue | SubStatus
    | TerritoryPost | TerritoryTransfer | Reminder | ItemMention | PayInification
    | ReferralReward | Flame | NewVerified | QuestComplete | FlameDay
    | Bulletinification | ContributorDisqualified | TurfGiftNotice | AmaNotice

  type Notifications {
    lastChecked: Date
    cursor: String
    notifications: [Notification!]!
  }

  type PushSubscription {
    id: ID!
    userId: ID!
    endpoint: String!
    p256dh: String!
    auth: String!
  }
`
