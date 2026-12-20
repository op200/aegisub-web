import { describe, expect, it } from 'vitest'

import { sanitizeMediaRange } from './mediaRange'

describe('sanitizeMediaRange', () => {
  it('drops zero placeholders when cue is specified', () => {
    expect(
      sanitizeMediaRange({
        cueId: '131',
        cueIndex: 127,
        startMs: 0,
        endMs: 0,
        startFrame: 0,
        endFrame: 0,
      }),
    ).toEqual({ cueId: '131', cueIndex: 127 })
  })

  it('keeps explicit start 0 when paired with a positive end', () => {
    expect(sanitizeMediaRange({ startMs: 0, endMs: 5000 })).toEqual({
      startMs: 0,
      endMs: 5000,
    })
    expect(sanitizeMediaRange({ startFrame: 0, endFrame: 10 })).toEqual({
      startFrame: 0,
      endFrame: 10,
    })
  })

  it('keeps lone start 0 and drops all-zero placeholder sets', () => {
    expect(sanitizeMediaRange({ startMs: 0 })).toEqual({ startMs: 0 })
    expect(sanitizeMediaRange({ startFrame: 0 })).toEqual({ startFrame: 0 })
    expect(sanitizeMediaRange({ startMs: 0, endMs: 0, startFrame: 0, endFrame: 0 })).toEqual({})
  })

  it('keeps explicit nonzero overrides and trims cue ids', () => {
    expect(
      sanitizeMediaRange({
        cueId: ' 131 ',
        startMs: 135520,
        endMs: 138690,
      }),
    ).toEqual({ cueId: '131', startMs: 135520, endMs: 138690 })
    expect(sanitizeMediaRange({ cueId: '   ', cueIndex: 0 })).toEqual({ cueIndex: 0 })
  })
})
