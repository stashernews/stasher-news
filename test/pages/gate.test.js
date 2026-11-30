/* eslint-env jest */
import { getServerSideProps } from '@/pages/gate'

jest.mock('../../lib/invite-gate', () => ({
  ...jest.requireActual('../../lib/invite-gate'),
  isGateEnabled: async () => false
}))
jest.mock('../../components/layout', () => ({ CenterLayout: () => null }))

test.each(['/\t/evil.example', '/\n/evil.example', '/\r/evil.example', '//evil.example', 'http://return.target/evil', '//return.target/evil'])('with the gate off, %j sends the visitor home', async (next) => {
  expect(await getServerSideProps({ query: { next } })).toEqual({ redirect: { destination: '/', permanent: false } })
})

test('with the gate off, an ordinary return target is kept', async () => {
  expect(await getServerSideProps({ query: { next: '/items/3?commentId=5' } }))
    .toEqual({ redirect: { destination: '/items/3?commentId=5', permanent: false } })
})
