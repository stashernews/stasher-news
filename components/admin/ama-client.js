import { gql } from '@apollo/client'

const AMA = gql`fragment AdminAmaFields on AdminAma {
  id title status startsAt endsAt freeUntil proofUrl pinOnPost notifyLive issuedAt itemId
  hosts reminders questions answered editable actions version
}`

export const AMAS = gql`${AMA}
query AdminAmas { adminAmas { ...AdminAmaFields } }`
export const AMA_ONE = gql`${AMA}
query AdminAma($id: Int!) { adminAma(id: $id) { ...AdminAmaFields } }`
export const SAVE_AMA = gql`mutation AdminSaveAma($input: AdminAmaInput!, $create: Boolean!, $reason: String!) {
  adminSaveAma(input: $input, create: $create, reason: $reason) { applyId applied alertDelivered error id refused }
}`
export const AMA_ACTION = gql`mutation AdminAmaAction($id: Int!, $action: AdminAmaAction!, $reason: String!, $expectedVersion: String!) {
  adminAmaAction(id: $id, action: $action, reason: $reason, expectedVersion: $expectedVersion) { applyId applied alertDelivered error id }
}`
