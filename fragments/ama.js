import { gql } from '@apollo/client'
import { COMMENT_FIELDS } from './comments'

export const AMA_FIELDS = gql`
  fragment AmaFields on Ama {
    id
    title
    status
    startsAt
    endsAt
    freeUntil
    postOpensAt
    postClosesAt
    proofUrl
    itemId
    questions
    answered
    meIsHost
    meReminded
    hosts {
      id
      name
    }
  }`

export const AMAS = gql`
  ${AMA_FIELDS}
  query Amas($when: AmaWhen!) {
    amas(when: $when) {
      ...AmaFields
      item {
        id
        title
      }
    }
  }`

export const AMA = gql`
  ${AMA_FIELDS}
  query Ama($id: ID!) {
    ama(id: $id) {
      ...AmaFields
    }
  }`

export const TOGGLE_AMA_REMINDER = gql`
  ${AMA_FIELDS}
  mutation toggleAmaReminder($amaId: ID!) {
    toggleAmaReminder(amaId: $amaId) {
      ...AmaFields
    }
  }`

export const AMA_ANSWERS = gql`
  ${COMMENT_FIELDS}
  query AmaAnswers($itemId: ID!) {
    amaAnswers(itemId: $itemId) {
      question {
        ...CommentFields
      }
      answers {
        ...CommentFields
      }
    }
  }`
