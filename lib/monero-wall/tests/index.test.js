/* eslint-env jest */
import {
  MONERO_WALL_MARKER, splitMoneroWallText, stripMoneroWallMarker,
  moneroWallConfigError, moneroWallUpdateError, buildMoneroWallView, indexableMoneroWallText,
  moneroWallCommentsEnabled, moneroWallCommentsConfigError
} from '@/lib/monero-wall'

// Marker-less wall fixtures: five-letter words joined by single spaces, so
// word k spans [6k, 6k+4] and the space after it sits at 6k+5. In a long run
// the 400-char teaser cap (indices 0-399) lands inside w0066, and the last
// whitespace at or before the cut is the space after w0065 (index 395).
const words = n => Array.from({ length: n }, (_, k) => `w${String(k).padStart(4, '0')}`).join(' ')
const LONG_TEXT = words(80) // 479 chars
const LONG_TEASER = words(66) // 395 chars: the cut trimmed back to a word boundary
const LONG_LOCKED = 'w0066 w0067 w0068 w0069 w0070 w0071 w0072 w0073 w0074 w0075 w0076 w0077 w0078 w0079'

const walled = (over = {}) => ({
  userId: 7,
  text: LONG_TEXT,
  moneroWallPricePiconeros: null,
  moneroWallThresholdPiconeros: null,
  moneroWallEnabledAt: new Date('2026-09-18T00:00:00Z'),
  moneroWallRemovedAt: null,
  ...over
})

describe('splitMoneroWallText', () => {
  test('splits at the marker and strips it from both sides', () => {
    const { teaserText, lockedText, hasMarker } = splitMoneroWallText(`intro\n${MONERO_WALL_MARKER}\nsecret`)
    expect(teaserText).toBe('intro')
    expect(lockedText).toBe('secret')
    expect(hasMarker).toBe(true)
  })

  test('the marker wins over the teaser cap', () => {
    const { teaserText, lockedText, hasMarker } = splitMoneroWallText(`intro\n${MONERO_WALL_MARKER}\n${LONG_TEXT}`)
    expect(teaserText).toBe('intro')
    expect(lockedText).toBe(LONG_TEXT)
    expect(hasMarker).toBe(true)
  })

  test('shows a post that fits the teaser cap in full, paragraphs included', () => {
    const { teaserText, lockedText, hasMarker } = splitMoneroWallText('intro para\n\nsecret body')
    expect(teaserText).toBe('intro para\n\nsecret body')
    expect(lockedText).toBe(null)
    expect(hasMarker).toBe(false)
  })

  test('reports no locked portion for a single paragraph', () => {
    const { teaserText, lockedText } = splitMoneroWallText('just one paragraph')
    expect(teaserText).toBe('just one paragraph')
    expect(lockedText).toBe(null)
  })

  test('a post exactly 400 chars long is shown in full', () => {
    const text = 'x'.repeat(400)
    expect(splitMoneroWallText(text)).toEqual({ teaserText: text, lockedText: null, hasMarker: false })
  })

  test('locks the characters past 400', () => {
    const { teaserText, lockedText, hasMarker } = splitMoneroWallText(`${'x'.repeat(400)}y`)
    expect(teaserText).toBe('x'.repeat(400))
    expect(lockedText).toBe('y')
    expect(hasMarker).toBe(false)
  })

  test('trims a cut that lands mid-word back to the last word boundary', () => {
    const { teaserText, lockedText, hasMarker } = splitMoneroWallText(LONG_TEXT)
    expect(teaserText).toBe(LONG_TEASER)
    expect(teaserText).toHaveLength(395)
    expect(lockedText).toBe(LONG_LOCKED)
    expect(hasMarker).toBe(false)
  })

  test('trims back to a word boundary as far as the middle of the teaser', () => {
    // words(40) is 239 chars and the y run starts at index 241: the cap lands
    // deep inside the run, and the nearest whitespace is the break before it
    const { teaserText, lockedText } = splitMoneroWallText(`${words(40)}\n\n${'y'.repeat(300)}`)
    expect(teaserText).toBe(words(40))
    expect(teaserText).toHaveLength(239)
    expect(lockedText).toBe('y'.repeat(300))
  })

  test('keeps the cut when the last word boundary is before the middle of the teaser', () => {
    // words(20) is 119 chars: trimming back to its paragraph break would
    // leave a 119-char teaser, so the cut stays at 400
    const { teaserText, lockedText } = splitMoneroWallText(`${words(20)}\n\n${'y'.repeat(400)}`)
    expect(teaserText).toBe(`${words(20)}\n\n${'y'.repeat(279)}`)
    expect(teaserText).toHaveLength(400)
    expect(lockedText).toBe('y'.repeat(121))
  })

  test('keeps the cut for text written without spaces', () => {
    // a heading line and a CJK body: the only whitespace is the heading's
    // line break, which would shrink the teaser to two characters
    const { teaserText, lockedText } = splitMoneroWallText(`标题\n\n${'汉'.repeat(600)}`)
    expect(teaserText).toBe(`标题\n\n${'汉'.repeat(396)}`)
    expect(teaserText).toHaveLength(400)
    expect(lockedText).toBe('汉'.repeat(204))
  })

  test('does not split a surrogate pair at the cut', () => {
    // 😀 is two UTF-16 code units and the cap lands between them
    const { teaserText, lockedText } = splitMoneroWallText(`${'x'.repeat(399)}😀${'y'.repeat(20)}`)
    expect(teaserText).toBe('x'.repeat(399))
    expect(lockedText).toBe(`😀${'y'.repeat(20)}`)
  })

  test('locks nothing when only whitespace falls past the cut', () => {
    const text = `${LONG_TEASER}      ` // 401 chars: the cut lands in the trailing spaces
    expect(splitMoneroWallText(text)).toEqual({ teaserText: text, lockedText: null, hasMarker: false })
  })

  test.each([
    // the cut lands just before a CRLF paragraph break
    [`${'x'.repeat(399)}\r\nsecret`, 'x'.repeat(399), 'secret'],
    // the cut lands two characters into the paragraph after the break
    [`${LONG_TEASER}\r\n\r\nsecret body`, LONG_TEASER, 'secret body']
  ])('splits CRLF text without leaving half a line break on either side', (text, teaserText, lockedText) => {
    expect(splitMoneroWallText(text)).toEqual({ teaserText, lockedText, hasMarker: false })
  })
})

describe('stripMoneroWallMarker', () => {
  test('removes the marker line from full text', () => {
    expect(stripMoneroWallMarker(`a\n${MONERO_WALL_MARKER}\nb`)).toBe('a\n\nb')
  })
})

describe('moneroWallConfigError', () => {
  const min = 100_000_000n // 0.0001 XMR
  test('accepts a valid price and threshold', () => {
    expect(moneroWallConfigError({ pricePiconeros: 1_000_000_000n, thresholdPiconeros: 5_000_000_000n, text: LONG_TEXT, minTipPiconeros: min })).toBe(null)
  })
  test('accepts a single paragraph with content past the teaser cap', () => {
    expect(moneroWallConfigError({ pricePiconeros: 1_000_000_000n, thresholdPiconeros: null, text: 'x'.repeat(401), minTipPiconeros: min })).toBe(null)
  })
  test('rejects a price below the min tip floor', () => {
    expect(moneroWallConfigError({ pricePiconeros: 1n, thresholdPiconeros: null, text: LONG_TEXT, minTipPiconeros: min })).toMatch(/min/i)
  })
  test('rejects a threshold below the price', () => {
    expect(moneroWallConfigError({ pricePiconeros: 5_000_000_000n, thresholdPiconeros: 1_000_000_000n, text: LONG_TEXT, minTipPiconeros: min })).toMatch(/threshold/i)
  })
  test('rejects when no locked content exists', () => {
    expect(moneroWallConfigError({ pricePiconeros: 1_000_000_000n, thresholdPiconeros: null, text: 'one paragraph only', minTipPiconeros: min })).toMatch(/preview/i)
  })
  test('rejects a post short enough to be shown in full, paragraph break or not', () => {
    expect(moneroWallConfigError({ pricePiconeros: 1_000_000_000n, thresholdPiconeros: null, text: 'intro para\n\nsecret body', minTipPiconeros: min })).toMatch(/preview/i)
  })
  test('the rejection explains the default preview and points at the marker', () => {
    const error = moneroWallConfigError({ pricePiconeros: 1_000_000_000n, thresholdPiconeros: null, text: 'intro para\n\nsecret body', minTipPiconeros: min })
    // each fact is checked inside its own sentence, so the advice's "preview"
    // cannot stand in for the first clause
    expect(error).toMatch(/^[^.]*first 400 characters[^.]*preview/i)
    expect(error).toMatch(/post is currently 400 characters or fewer/i)
    expect(error).toMatch(/use the \[monerowall\] marker in the text editor[^.]*custom preview length/i)
  })
  test('a marker with nothing below it is told so, not sent to add a marker', () => {
    const error = moneroWallConfigError({ pricePiconeros: 1_000_000_000n, thresholdPiconeros: null, text: `intro\n${MONERO_WALL_MARKER}`, minTipPiconeros: min })
    expect(error).toMatch(/content below the \[monerowall\] marker/i)
    expect(error).not.toMatch(/preview/i)
  })
})

describe('moneroWallUpdateError', () => {
  const old = walled({ moneroWallPricePiconeros: 1_000_000_000n })
  test('freezes changes after the first payment', () => {
    expect(moneroWallUpdateError({ old, nextPrice: 2_000_000_000n, nextThreshold: null, frozen: true, minTipPiconeros: 100_000_000n, text: old.text })).toMatch(/frozen/i)
  })
  test('allows X/T edits before the first payment', () => {
    expect(moneroWallUpdateError({ old, nextPrice: 2_000_000_000n, nextThreshold: null, frozen: false, minTipPiconeros: 100_000_000n, text: old.text })).toBe(null)
  })
  test('is a no-op when values are unchanged', () => {
    expect(moneroWallUpdateError({ old, nextPrice: 1_000_000_000n, nextThreshold: null, frozen: true, minTipPiconeros: 100_000_000n, text: old.text })).toBe(null)
  })
  test('allows a text-only edit that leaves no locked content (unchanged X/T)', () => {
    expect(moneroWallUpdateError({ old, nextPrice: 1_000_000_000n, nextThreshold: null, frozen: true, minTipPiconeros: 100_000_000n, text: 'one paragraph only' })).toBe(null)
  })
  test('still rejects removing the locked content when X/T change', () => {
    expect(moneroWallUpdateError({ old, nextPrice: 2_000_000_000n, nextThreshold: null, frozen: false, minTipPiconeros: 100_000_000n, text: 'one paragraph only' })).toMatch(/preview/i)
  })
  test('rejects nulling both X and T via edit — removal goes through removeMoneroWall', () => {
    expect(moneroWallUpdateError({ old, nextPrice: null, nextThreshold: null, frozen: false, minTipPiconeros: 100_000_000n, text: old.text })).toMatch(/remove/i)
  })
  test('rejects adding a wall to a never-walled post at edit (create-time only)', () => {
    expect(moneroWallUpdateError({ old: walled({ moneroWallEnabledAt: null }), nextPrice: 1_000_000_000n, nextThreshold: null, frozen: false, minTipPiconeros: 100_000_000n, text: 'a\n\nb' })).toMatch(/created/i)
  })
  test('rejects re-adding a removed wall', () => {
    expect(moneroWallUpdateError({ old: walled({ moneroWallRemovedAt: new Date('2026-09-20T00:00:00Z') }), nextPrice: 1_000_000_000n, nextThreshold: null, frozen: false, minTipPiconeros: 100_000_000n, text: 'a\n\nb' })).toMatch(/re-add|cannot be re/i)
  })
})

describe('buildMoneroWallView', () => {
  test('locks for a stranger with only partial progress', () => {
    const item = walled({ moneroWallPricePiconeros: 1_000_000_000n, moneroWallThresholdPiconeros: 5_000_000_000n })
    const view = buildMoneroWallView({ item, meId: 99, progressPiconeros: 2_000_000_000n, myContributionPiconeros: 0n, frozen: false })
    expect(view.locked).toBe(true)
    expect(view.publiclyUnlocked).toBe(false)
    expect(view.remainingPiconeros).toBe(3_000_000_000n)
  })
  test('publicly unlocks at the threshold for everyone', () => {
    const item = walled({ moneroWallThresholdPiconeros: 5_000_000_000n })
    const view = buildMoneroWallView({ item, meId: null, progressPiconeros: 5_000_000_000n, myContributionPiconeros: 0n, frozen: true })
    expect(view.locked).toBe(false)
    expect(view.publiclyUnlocked).toBe(true)
  })
  test('personally unlocks a contributor at the price', () => {
    const item = walled({ moneroWallPricePiconeros: 1_000_000_000n })
    const view = buildMoneroWallView({ item, meId: 99, progressPiconeros: 1_000_000_000n, myContributionPiconeros: 1_000_000_000n, frozen: true })
    expect(view.locked).toBe(false)
  })
  test('never locks the author', () => {
    const item = walled({ moneroWallPricePiconeros: 9_000_000_000n })
    const view = buildMoneroWallView({ item, meId: 7, progressPiconeros: 0n, myContributionPiconeros: 0n, frozen: false })
    expect(view.locked).toBe(false)
  })
  test('returns null for a non-walled item', () => {
    expect(buildMoneroWallView({ item: walled({ moneroWallEnabledAt: null }), meId: 1, progressPiconeros: 0n, myContributionPiconeros: 0n, frozen: false })).toBe(null)
  })
  test('returns null for a removed wall (one-way removal)', () => {
    expect(buildMoneroWallView({ item: walled({ moneroWallRemovedAt: new Date('2026-09-20T00:00:00Z') }), meId: 1, progressPiconeros: 0n, myContributionPiconeros: 0n, frozen: false })).toBe(null)
  })
})

describe('moneroWallCommentsEnabled', () => {
  const walledComments = (over = {}) => walled({ moneroWallCoversComments: true, ...over })
  test('is true for an active wall covering comments', () => {
    expect(moneroWallCommentsEnabled(walledComments())).toBe(true)
  })
  test('is false when the wall does not cover comments', () => {
    expect(moneroWallCommentsEnabled(walled())).toBe(false)
  })
  test('is false once the discussion is opened (one-way lift)', () => {
    expect(moneroWallCommentsEnabled(walledComments({ moneroWallCommentsRemovedAt: new Date('2026-09-21T00:00:00Z') }))).toBe(false)
  })
  test('is false when the whole wall is removed (removal is a superset)', () => {
    expect(moneroWallCommentsEnabled(walledComments({ moneroWallRemovedAt: new Date('2026-09-20T00:00:00Z') }))).toBe(false)
  })
  test('is false for a never-walled or missing item', () => {
    expect(moneroWallCommentsEnabled(walledComments({ moneroWallEnabledAt: null }))).toBe(false)
    expect(moneroWallCommentsEnabled(null)).toBe(false)
  })
})

describe('moneroWallCommentsConfigError', () => {
  const leg = { hasWallLeg: true }
  test('accepts the flag at creation with a wall leg', () => {
    expect(moneroWallCommentsConfigError({ coversComments: true, ...leg, old: null })).toBe(null)
  })
  test('rejects the flag at creation without a wall', () => {
    expect(moneroWallCommentsConfigError({ coversComments: true, hasWallLeg: false, old: null })).toMatch(/requires a monerowall/i)
  })
  test('rejects enabling the flag at edit on a post without it (create-time only)', () => {
    const old = walled({ moneroWallCoversComments: false })
    expect(moneroWallCommentsConfigError({ coversComments: true, ...leg, old })).toMatch(/created/i)
  })
  test('accepts resubmitting the stored value at edit', () => {
    const old = walled({ moneroWallCoversComments: true })
    expect(moneroWallCommentsConfigError({ coversComments: true, ...leg, old })).toBe(null)
  })
  test('ignores a falsy flag everywhere', () => {
    expect(moneroWallCommentsConfigError({ coversComments: false, hasWallLeg: false, old: null })).toBe(null)
    expect(moneroWallCommentsConfigError({ coversComments: null, hasWallLeg: false, old: walled() })).toBe(null)
  })
})

describe('buildMoneroWallView comments fields', () => {
  test('reports coversComments and commentsLocked for a locked viewer', () => {
    const item = walled({ moneroWallCoversComments: true, moneroWallPricePiconeros: 1_000_000_000n })
    const view = buildMoneroWallView({ item, meId: 99, progressPiconeros: 0n, myContributionPiconeros: 0n, frozen: false })
    expect(view.coversComments).toBe(true)
    expect(view.commentsLocked).toBe(true)
    expect(view.locked).toBe(true)
  })
  test('commentsLocked is false once the viewer is entitled', () => {
    const item = walled({ moneroWallCoversComments: true, moneroWallPricePiconeros: 1_000_000_000n })
    const view = buildMoneroWallView({ item, meId: 99, progressPiconeros: 0n, myContributionPiconeros: 1_000_000_000n, frozen: false })
    expect(view.coversComments).toBe(true)
    expect(view.commentsLocked).toBe(false)
  })
  test('commentsLocked is false when the discussion is opened', () => {
    const item = walled({ moneroWallCoversComments: true, moneroWallPricePiconeros: 1_000_000_000n, moneroWallCommentsRemovedAt: new Date('2026-09-21T00:00:00Z') })
    const view = buildMoneroWallView({ item, meId: 99, progressPiconeros: 0n, myContributionPiconeros: 0n, frozen: false })
    expect(view.coversComments).toBe(false)
    expect(view.commentsLocked).toBe(false)
  })
  test('commentsLocked is false when the wall never covered comments', () => {
    const view = buildMoneroWallView({ item: walled({ moneroWallPricePiconeros: 1_000_000_000n }), meId: 99, progressPiconeros: 0n, myContributionPiconeros: 0n, frozen: false })
    expect(view.coversComments).toBe(false)
    expect(view.commentsLocked).toBe(false)
  })
})

describe('indexableMoneroWallText', () => {
  test('returns teaser only for walled items', () => {
    expect(indexableMoneroWallText(walled())).toBe(LONG_TEASER)
  })
  test('returns full text for non-walled items', () => {
    expect(indexableMoneroWallText(walled({ moneroWallEnabledAt: null }))).toBe(LONG_TEXT)
  })
  test('returns full text for removed walls', () => {
    expect(indexableMoneroWallText(walled({ moneroWallRemovedAt: new Date('2026-09-20T00:00:00Z') }))).toBe(LONG_TEXT)
  })
})
