/* eslint-env jest */
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { parseHTML } from 'linkedom'

const mockStop = jest.fn()
const mockReload = jest.fn()
const mockPrepare = jest.fn(async () => {})
const mockResume = jest.fn()

jest.mock('@apollo/client/react', () => ({ useApolloClient: () => ({ stop: mockStop }) }))
jest.mock('next/router', () => ({ useRouter: () => ({ reload: mockReload }) }))
jest.mock('../../components/serviceworker', () => ({ useServiceWorker: () => ({ prepareAccountSwitch: mockPrepare, resumePushSubscription: mockResume }) }))
jest.mock('../../components/use-cookie', () => ({ __esModule: true, default: () => ['7', jest.fn()] }))
jest.mock('../../lib/auth', () => ({ MULTI_AUTH_POINTER: 'pointer' }))
jest.mock('../../components/account', () => ({ useAccounts: () => [] }))
jest.mock('../../components/obstacle', () => ({
  ObstacleButtons: ({ onConfirm, confirmText }) => require('react').createElement('button', { id: 'confirm', onClick: onConfirm }, confirmText)
}))
jest.mock('../../lib/rebrand-copy', () => ({ COPY: { logoutConfirm: 'Log out?', logoutKeepsAccounts: 'Others stay signed in.' } }))

const LogoutObstacle = require('../../components/nav/logout-obstacle').default

async function clickLogout () {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>')
  window.localStorage = { removeItem: jest.fn() }
  const old = { window: global.window, document: global.document, navigator: global.navigator, IS_REACT_ACT_ENVIRONMENT: global.IS_REACT_ACT_ENVIRONMENT }
  Object.assign(global, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(window.document.getElementById('root'))
  try {
    await act(async () => root.render(React.createElement(LogoutObstacle, { onClose: jest.fn() })))
    await act(async () => window.document.getElementById('confirm').click())
    return window.document.getElementById('root').innerHTML
  } finally {
    await act(async () => root.unmount())
    Object.assign(global, old)
  }
}

beforeEach(() => { jest.clearAllMocks() })
afterEach(() => { jest.restoreAllMocks() })

test('stops in-flight requests before posting the logout', async () => {
  const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true })
  await clickLogout()
  expect(mockStop).toHaveBeenCalledTimes(1)
  expect(mockStop.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0])
  expect(fetchMock).toHaveBeenCalledWith('/api/logout', { method: 'POST', credentials: 'include' })
  expect(mockReload).toHaveBeenCalledTimes(1)
})

test('a failed logout', async () => {
  jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false })
  const html = await clickLogout()
  expect(mockResume).toHaveBeenCalledTimes(1)
  expect(mockReload).not.toHaveBeenCalled()
  expect(html).toContain('Could not log out')
})
