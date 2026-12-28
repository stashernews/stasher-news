import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-math'
import { visit, EXIT } from 'unist-util-visit'
import { mentionTransform, itemMentionTransform } from '@/lib/lexical/mdast/transforms/mentions'
import { MAX_MENTION_CANDIDATES } from '@/lib/constants'

const MAX_PG_INT = 2147483647

// extract user and item mentions from an item's markdown
export function extractMentions (text, { maxCandidates = MAX_MENTION_CANDIDATES } = {}) {
  // no text, or no clear signs of mentions, so nothing to extract
  if (!text?.trim() || (!text.includes('@') && !text.includes('/items/'))) {
    return { userNames: [], itemIds: [] }
  }

  const limit = Number.isInteger(maxCandidates) && maxCandidates > 0 ? maxCandidates : MAX_MENTION_CANDIDATES

  let tree
  try {
    tree = fromMarkdown(text, {
      extensions: [gfm(), math({ singleDollarTextMath: false })],
      mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()]
    })
  } catch {
    // never let malformed markdown block item creation/notifications
    return { userNames: [], itemIds: [] }
  }

  mentionTransform(tree)
  itemMentionTransform(tree)

  const seenUsers = new Set()
  const userNames = []
  const itemIds = new Set()

  visit(tree, ['userMention', 'itemMention'], (node) => {
    if (node.type === 'userMention') {
      if (userNames.length < limit) {
        const name = node.value.name
        const key = name?.toLowerCase()
        if (key && !seenUsers.has(key)) {
          seenUsers.add(key)
          userNames.push(name)
        }
      }
    } else if (itemIds.size < limit) {
      const id = Number(node.value.id)
      if (Number.isInteger(id) && id > 0 && id <= MAX_PG_INT) itemIds.add(id)
    }

    if (userNames.length >= limit && itemIds.size >= limit) {
      return EXIT
    }
  })

  return { userNames, itemIds: [...itemIds] }
}
