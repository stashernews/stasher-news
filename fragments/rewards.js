import gql from 'graphql-tag'
import { ITEM_FIELDS, ITEM_FULL_FIELDS } from './items'

export const REWARDS = gql`
  query rewards($when: String) {
    rewards(when: $when) {
      total
      time
      sources {
        name
        value
      }
    }
  }`

export const ME_REWARDS = gql`
  ${ITEM_FULL_FIELDS}
  query meRewards($when: [String!]) {
    rewards(when: $when) {
      total
      time
      sources {
        name
        value
      }
      periodStart
      periodEnd
    }
    meRewards(when: $when) {
      total
      rewards {
        type
        rank
        piconeros
        item {
          ...ItemFullFields
          text
        }
      }
    }
  }`

export const CREATOR_REWARDS = gql`
  ${ITEM_FIELDS}
  query creatorRewards($name: String, $cursor: String) {
    creatorRewards(name: $name, cursor: $cursor) {
      cursor
      wins {
        rank
        weekStart
        windowStart
        windowEnd
        awardedAt
        item {
          ...ItemFields
        }
      }
    }
  }`
