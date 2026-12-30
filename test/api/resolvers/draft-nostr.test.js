/* eslint-env jest */
import { nip19 } from 'nostr-tools'
import draftResolvers from '@/api/resolvers/draft'

jest.mock('../../../lib/drafts', () => ({
  __esModule: true,
  assertDraftCaps: jest.fn(async () => []),
  syncDraftPins: jest.fn(async () => {})
}))

jest.mock('../../../lib/rate-limit', () => ({
  __esModule: true,
  rateLimit: jest.fn(() => ({ allowed: true }))
}))

describe('upsertDraft nostr extras', () => {
  const validNoteId = nip19.noteEncode('d'.repeat(64))

  function makeModels () {
    const created = []
    return {
      created,
      $transaction: async fn => fn({
        draft: {
          create: async ({ data }) => {
            const row = { id: 1, ...data }
            created.push(row)
            return row
          }
        }
      })
    }
  }

  it('persists validated importedNoteId and explicit crosspost in Draft.extra', async () => {
    const models = makeModels()
    const result = await draftResolvers.Mutation.upsertDraft(
      null,
      {
        input: {
          type: 'DISCUSSION',
          title: 'Hello',
          text: 'World',
          importedNoteId: validNoteId,
          crosspost: false
        }
      },
      { me: { id: 7 }, models }
    )

    expect(result.extra).toEqual({ importedNoteId: validNoteId, crosspost: false })
    expect(JSON.parse(draftResolvers.Draft.extra(result))).toEqual({
      importedNoteId: validNoteId,
      crosspost: false
    })
  })

  it('rejects invalid importedNoteId values', async () => {
    const models = makeModels()
    await expect(draftResolvers.Mutation.upsertDraft(
      null,
      {
        input: {
          type: 'DISCUSSION',
          title: 'Hello',
          importedNoteId: 'not-a-valid-note'
        }
      },
      { me: { id: 7 }, models }
    )).rejects.toThrow(/invalid nostr note id/i)
    expect(models.created).toHaveLength(0)
  })
})
