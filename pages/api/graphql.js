import { ApolloServer } from '@apollo/server'
import { startServerAndCreateNextHandler } from '@as-integrations/next'
import resolvers from '@/api/resolvers'
import models from '@/api/models'
import typeDefs from '@/api/typeDefs'
import { getServerSession } from 'next-auth/next'
import { getAuthOptions } from './auth/[...nextauth]'
import search from '@/api/search'
import { multiAuthMiddleware } from '@/lib/auth'
import { depthLimit } from '@graphile/depth-limit'
import { COMMENT_DEPTH_LIMIT, USER_ID } from '@/lib/constants'
import { ApolloServerPluginLandingPageDisabled } from '@apollo/server/plugin/disabled'
import { logWarn, logError } from '@/lib/logger'
import { formatGraphqlError } from '@/lib/formatGraphqlError'
import { apiKeyGuardPlugin } from '@/lib/apiKeyGuard'
import { lexicalStateLoader } from '@/lib/lexical/server/loader'
import { createMoneroWallLoader, createRootItemLoader } from '@/lib/monero-wall/loader'
import { createMoneroWallRatingLoader } from '@/lib/monero-wall/rating-loader'
import { createUserLoader, createSubLoader, createQuotedItemLoader } from '@/api/loaders'
import { createCreatorRewardLoader } from '@/lib/creatorRewards'
import { lwsClient } from '@/api/monero/lwsClient'
import { isIngressOnion, limitSubject, subjectRateLimit } from '@/lib/limit-subject'
import { GqlInputError } from '@/lib/error'
import { assertSelectionBudget, SELECTION_BUDGET } from '@/lib/graphqlSelectionBudget'

const apolloServer = new ApolloServer({
  typeDefs,
  resolvers,
  introspection: process.env.GRAPHQL_INTROSPECTION === 'true' ||
    (process.env.NODE_ENV !== 'production' && process.env.GRAPHQL_INTROSPECTION !== 'false'),
  validationRules: [depthLimit({
    revealDetails: true,
    maxListDepth: COMMENT_DEPTH_LIMIT,
    maxDepth: 20,
    maxIntrospectionDepth: 20,
    maxDepthByFieldCoordinates: {
      '__Type.ofType': 20,
      'Item.comments': COMMENT_DEPTH_LIMIT,
      'Comments.comments': COMMENT_DEPTH_LIMIT
    }
  })],
  // the same token limit as the pre-check in the handler, applied again when Apollo parses
  parseOptions: { maxTokens: SELECTION_BUDGET.maxTokens },
  formatError: formatGraphqlError,
  plugins: [{
    requestDidStart (initialRequestContext) {
      return {
        executionDidStart () {
          return {
            willResolveField ({ source, args, context, info }) {
              const start = process.hrtime.bigint()
              return (error, result) => {
                const end = process.hrtime.bigint()
                const ms = Number((end - start) / 1000000n)
                const fields = { path: `${info.parentType.name}.${info.fieldName}`, ms }
                if (process.env.GRAPHQL_SLOW_LOGS_MS && ms > process.env.GRAPHQL_SLOW_LOGS_MS) {
                  logWarn(fields, 'slow GraphQL field')
                }
                if (error) {
                  logWarn({ ...fields, error: error.message }, 'GraphQL field error')
                }
              }
            },
            async executionDidEnd (err) {
              if (err) {
                logError({ error: err.message }, 'GraphQL execution error')
              }
            }
          }
        }
      }
    }
  }, apiKeyGuardPlugin(), ApolloServerPluginLandingPageDisabled()]
})

async function resolveGraphqlIdentity (req, res) {
  const apiKey = req.headers['x-api-key']
  if (apiKey) {
    const [user] = await models.$queryRaw`
      SELECT id, name, "apiKeyEnabled"
      FROM users
      WHERE "apiKeyHash" = encode(digest(${apiKey}, 'sha256'), 'hex')
      LIMIT 1`
    if (user?.apiKeyEnabled && Number(user.id) !== USER_ID.anon) {
      const { apiKeyEnabled, ...sessionFields } = user
      return { me: { ...sessionFields, apiKey: true }, headers: req.headers }
    }
    return { me: null, headers: req.headers }
  }
  req = await multiAuthMiddleware(req, res)
  const session = await getServerSession(req, res, getAuthOptions(req))
  return { me: session?.user ?? null, headers: req.headers }
}

const admittedIdentities = new WeakMap()

const apolloHandler = startServerAndCreateNextHandler(apolloServer, {
  context: async (req, res) => {
    const { me, headers } = admittedIdentities.get(req) ?? await resolveGraphqlIdentity(req, res)
    const userLoader = createUserLoader(models)
    const subLoader = createSubLoader(models)
    const moneroWallLoader = createMoneroWallLoader({ models, me })
    return {
      models,
      headers,
      me,
      search,
      userLoader,
      subLoader,
      monero: lwsClient,
      lexicalStateLoader: lexicalStateLoader({ me, userLoader, models }),
      moneroWallLoader,
      rootItemLoader: createRootItemLoader({ models }),
      quotedItemLoader: createQuotedItemLoader({ models, me }),
      creatorRewardLoader: createCreatorRewardLoader(models),
      moneroWallRatingLoader: createMoneroWallRatingLoader({ models, me, moneroWallLoader })
    }
  }
})

// The burst limits of the entry point. The mirror budget defaults to ten times
// the burst, so an operator who overrides the burst moves the onion default
// with it — but only from a finite positive number: a non-numeric or
// non-positive GRAPHQL_RATE_LIMIT makes `burst` unusable (its own pre-existing
// behaviour, left alone here) and must never drag the mirror budget below the
// literal the derived default replaced. An explicit onion limit always wins.
export function resolveGraphqlBursts (env = process.env) {
  const burst = Number(env.GRAPHQL_RATE_LIMIT ?? 300)
  const configuredOnion = Number(env.GRAPHQL_RATE_LIMIT_ONION)
  const defaultOnion = burst * 10
  const burstOnion = Number.isFinite(configuredOnion) && configuredOnion > 0
    ? configuredOnion
    : Number.isFinite(defaultOnion) && defaultOnion > 0 ? defaultOnion : 3000
  return { burst, burstOnion }
}

// Reject GET requests with non-standard Content-Type headers (e.g. message/*)
// to prevent cross-site timing attacks that bypass CORS preflight checks.
export default async function protectedContentTypeHandler (req, res) {
  // Check raw headers so duplicate Content-Type headers can't hide an invalid value.
  const invalidGetContentType = req.method === 'GET' &&
    req.rawHeaders.some((name, i, headers) =>
      i % 2 === 0 &&
      name.toLowerCase() === 'content-type' &&
      headers[i + 1]
        .split(',')
        .some(value => value.split(';', 1)[0].trim().toLowerCase() !== 'application/json')
    )

  if (invalidGetContentType) {
    return res.status(400).json({ error: 'Invalid Content-Type' })
  }

  const { burst, burstOnion } = resolveGraphqlBursts()
  const onion = isIngressOnion(req.headers)
  const subjectFor = me => limitSubject({ me, headers: req.headers, socketAddress: req.socket?.remoteAddress })
  const admit = (name, subject, onionLimit) => {
    const rl = subjectRateLimit({ name, subject, limit: burst, onionLimit, windowMs: 10_000 })
    if (rl.allowed) return true
    res.setHeader('Retry-After', Math.ceil(rl.retryAfterMs / 1000))
    res.status(429).json({ error: 'Too many requests' })
    return false
  }
  // Bound mirror authentication work separately from the per-account and
  // anonymous budgets, leaving room for signed-in traffic.
  if (!admit(onion ? 'gql-ingress' : 'gql', subjectFor(null), burstOnion * 2)) return

  // Bound the document before Apollo parses and validates it.
  try {
    assertSelectionBudget(req.method === 'GET' ? req.query?.query : req.body?.query)
  } catch (e) {
    if (!(e instanceof GqlInputError)) throw e
    return res.status(400).json({ errors: [{ message: e.message, extensions: e.extensions }] })
  }

  if (!onion) return apolloHandler(req, res)

  // Both multi-auth and NextAuth may stage cookies while resolving identity.
  // Publish them only after the effective identity passes admission.
  let cookies = [res.getHeader('Set-Cookie') ?? []].flat()
  const authResponse = {
    getHeader: () => cookies,
    setHeader: (_, values) => { cookies = values },
    appendHeader: (_, value) => { cookies = [cookies, value].flat() }
  }
  const identity = await resolveGraphqlIdentity(req, authResponse)
  if (!admit('gql', subjectFor(identity.me), burstOnion)) return
  if (cookies.length) res.setHeader('Set-Cookie', cookies)
  admittedIdentities.set(req, identity)
  try {
    return await apolloHandler(req, res)
  } finally {
    admittedIdentities.delete(req)
  }
}
