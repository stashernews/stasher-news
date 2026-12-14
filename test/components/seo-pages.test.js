/* eslint-env jest */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Rewards from '@/pages/rewards'
import Transparency from '@/pages/transparency'
import CreatorRewardsArchive from '@/pages/rewards/creators'
import {
  REWARDS_TITLE,
  REWARDS_DESCRIPTION,
  TRANSPARENCY_TITLE,
  TRANSPARENCY_DESCRIPTION,
  CREATOR_REWARDS_TITLE,
  CREATOR_REWARDS_DESCRIPTION
} from '@/lib/seo'

let mockData
let layoutProps
// `@/` aliases resolve in import statements (rewritten at transform time) but
// not in jest.mock() strings, so mock specifiers here are relative paths.
// getServerSideProps is built at module load and pulls in the whole API layer
jest.mock('../../api/ssrApollo', () => ({ getGetServerSideProps: () => async () => ({ props: {} }) }))
jest.mock('@apollo/client', () => {
  const { gql } = require('graphql-tag')
  return { __esModule: true, gql }
})
jest.mock('@apollo/client/react', () => ({ useQuery: () => ({ data: mockData, fetchMore: jest.fn() }) }))
jest.mock('../../components/use-data', () => ({ useData: () => mockData }))
jest.mock('../../components/layout', () => {
  const React = require('react')
  return {
    __esModule: true,
    default: props => {
      layoutProps = props
      return React.createElement('main', null, props.children)
    }
  }
})
jest.mock('next/dynamic', () => () => () => null)
jest.mock('next/link', () => {
  const React = require('react')
  return {
    __esModule: true,
    default: ({ href, children, ...rest }) => React.createElement('a', { href: typeof href === 'string' ? href : '/', ...rest }, children)
  }
})
jest.mock('react-bootstrap', () => {
  const React = require('react')
  const Box = ({ children }) => React.createElement('div', null, children)
  return { __esModule: true, Row: Box, Col: Box }
})
jest.mock('react-bootstrap/Button', () => {
  const React = require('react')
  return { __esModule: true, default: ({ children, ...rest }) => React.createElement('button', rest, children) }
})
jest.mock('../../components/contributor-rewards', () => () => null)
jest.mock('../../components/donate-modal', () => () => null)
jest.mock('../../components/creator-reward-list', () => () => null)
jest.mock('../../components/copy-chip', () => ({ __esModule: true, default: ({ children }) => children }))
jest.mock('../../components/modal', () => ({ useShowModal: () => jest.fn() }))

const transparencyData = () => ({
  rewardsWalletInfo: {
    address: 'addr',
    viewKey: 'view',
    network: 'MAINNET',
    balanceNeedsReconciliation: false,
    accountingUncertain: false,
    reconciliationCheckedAt: null,
    reconciliationEvidenceCurrent: false,
    opsUnderfunded: false,
    inflowMix: {
      downvoteBps: 0,
      postingFeeBps: 0,
      territoryFeeBps: 0,
      walletlessTipBps: 0,
      otherBps: 0,
      rewardsShareBps: 0,
      downvoteRewardsPct: 0,
      postingFeeRewardsPct: 0,
      territoryFeeRewardsPct: 0,
      walletlessTipRewardsPct: 0
    }
  },
  curatorBudget: { mode: 'LEGACY', targetMultBps: null, drawdownWeeks: null },
  rewardsPoolHealth: {
    status: 'STABLE',
    runway: null,
    distributionCount: 0,
    payoutCount: 0,
    curatorCount: 0,
    deliveredPayoutBps: null,
    medianPayoutPiconeros: null
  },
  rewardDistributions: []
})

test('transparency sets metadata overrides and a single H1 with H2 sections', () => {
  mockData = transparencyData()
  const html = renderToStaticMarkup(<Transparency />)
  expect(layoutProps.title).toBe(TRANSPARENCY_TITLE)
  expect(layoutProps.description).toBe(TRANSPARENCY_DESCRIPTION)
  expect(html).toContain('<h1 class="text-center text-muted fs-2">Rewards Wallet Transparency</h1>')
  expect(html).toContain('<h2 class="text-muted fs-4 mt-4">Pool health</h2>')
  expect(html).not.toContain('<h4')
})

test('rewards sets metadata overrides and an H1', () => {
  mockData = {
    rewards: [{ sources: [], time: null }],
    curatorBudget: { mode: 'LEGACY', fallbackBudgetPiconeros: null, projectedPiconeros: null, multBps: null, windingDown: false },
    contributorPool: null
  }
  const html = renderToStaticMarkup(<Rewards />)
  expect(layoutProps.title).toBe(REWARDS_TITLE)
  expect(layoutProps.description).toBe(REWARDS_DESCRIPTION)
  expect(html).toContain('<h1 class="text-center text-muted fs-4 mb-2">Rewards</h1>')
})

test('creator rewards archive sets metadata overrides and keeps its H1', () => {
  mockData = { creatorRewards: { cursor: null, wins: [] } }
  const html = renderToStaticMarkup(<CreatorRewardsArchive />)
  expect(layoutProps.title).toBe(CREATOR_REWARDS_TITLE)
  expect(layoutProps.description).toBe(CREATOR_REWARDS_DESCRIPTION)
  expect(html).toContain('<h1 class="fs-4 mt-1 mb-1">Creator rewards archive</h1>')
})
