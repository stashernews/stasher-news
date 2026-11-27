/* eslint-env jest */
// The web client's retry link, run against a real link chain and the real
// error classes: a query the server refuses must fail at once instead of
// being sent again until the page is closed.
import { ApolloLink, gql } from '@apollo/client'
import { ServerError } from '@apollo/client/errors'
import { Observable } from 'rxjs'
import { retryLink } from '@/lib/apollo'

const QUERY = gql`query Me { me { id } }`
const MUTATION = gql`mutation DeleteItem { deleteItem(id: 1) }`

const refused = status => new ServerError(`Response not successful: Received status code ${status}`, { response: { status }, bodyText: '' })

// a link under the retry link that fails every request with `error`
function failingWith (error) {
  const state = { attempts: 0 }
  const failing = new ApolloLink(() => new Observable(observer => {
    state.attempts += 1
    observer.error(error)
  }))
  return { state, link: ApolloLink.from([retryLink, failing]) }
}

// what the client sees: the result, or the error once the retry link gives up
const outcome = (link, query) => new Promise(resolve => {
  link.request({ query }).subscribe({ next: resolve, error: resolve })
})

const settleMicrotasks = () => jest.advanceTimersByTimeAsync(0)

describe('retry link', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  test('a query refused with 400 fails at once', async () => {
    const error = refused(400)
    const { state, link } = failingWith(error)
    const settled = outcome(link, QUERY)

    await settleMicrotasks()

    expect(await settled).toBe(error)
    expect(state.attempts).toBe(1)
  })

  test.each([[401], [404]])('a query refused with %i fails at once', async (status) => {
    const error = refused(status)
    const { state, link } = failingWith(error)
    const settled = outcome(link, QUERY)

    await settleMicrotasks()

    expect(await settled).toBe(error)
    expect(state.attempts).toBe(1)
  })

  test.each([[429], [500]])('a query answered with %i is sent again', async (status) => {
    const { state, link } = failingWith(refused(status))
    const subscription = link.request({ query: QUERY }).subscribe({ error: () => {} })

    await jest.advanceTimersByTimeAsync(1000)

    expect(state.attempts).toBeGreaterThan(1)
    subscription.unsubscribe()
  })

  test('a query that fails on the network is sent again', async () => {
    const { state, link } = failingWith(new TypeError('Failed to fetch'))
    const subscription = link.request({ query: QUERY }).subscribe({ error: () => {} })

    await jest.advanceTimersByTimeAsync(1000)

    expect(state.attempts).toBeGreaterThan(1)
    subscription.unsubscribe()
  })

  test('a mutation that fails on the network is not sent again', async () => {
    const error = new TypeError('Failed to fetch')
    const { state, link } = failingWith(error)
    const settled = outcome(link, MUTATION)

    await settleMicrotasks()

    expect(await settled).toBe(error)
    expect(state.attempts).toBe(1)
  })
})
