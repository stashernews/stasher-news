process.env.NEXT_PUBLIC_URL = 'https://stasher.news'

const { extractMentions } = await import('@/lib/lexical/server/mentions')
const { MAX_MENTION_CANDIDATES } = await import('@/lib/constants')

const manyUsers = Array.from({ length: 120 }, (_, i) => `@user${i}`).join(' ')
const manyItems = Array.from({ length: 120 }, (_, i) => `https://stasher.news/items/${i + 1}`).join(' ')

const usersOnly = extractMentions(manyUsers)
const itemsOnly = extractMentions(manyItems)
const mixed = extractMentions(`${manyUsers} ${manyItems}`)
const deduped = extractMentions('@Alice @alice @ALICE @bob')
const dupesBeforeUnique = extractMentions(`${'@same '.repeat(80)}@second`)
const invalidIds = extractMentions('https://stasher.news/items/0 https://stasher.news/items/-5 https://stasher.news/items/999999999999999 https://stasher.news/items/42')

const results = {
  capsUsers: usersOnly.userNames.length === MAX_MENTION_CANDIDATES && usersOnly.userNames[0] === 'user0',
  capsItems: itemsOnly.itemIds.length === MAX_MENTION_CANDIDATES && itemsOnly.itemIds[0] === 1,
  capsMixed: mixed.userNames.length === MAX_MENTION_CANDIDATES && mixed.itemIds.length === MAX_MENTION_CANDIDATES,
  dedupesCaseInsensitive: deduped.userNames.length === 2 && deduped.userNames[0] === 'Alice' && deduped.userNames[1] === 'bob',
  dupesDoNotStarveNext: dupesBeforeUnique.userNames.length === 2 && dupesBeforeUnique.userNames[1] === 'second',
  ignoresInvalidIds: invalidIds.itemIds.length === 1 && invalidIds.itemIds[0] === 42
}

const pass = Object.values(results).every(Boolean)
console.log(JSON.stringify({
  pass,
  results,
  maxCandidates: MAX_MENTION_CANDIDATES,
  ...(pass ? {} : { actual: { users: usersOnly.userNames.length, items: itemsOnly.itemIds.length, deduped, dupesBeforeUnique, invalidIds } })
}))
if (!pass) process.exit(1)
