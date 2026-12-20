import { describe, expect, it } from 'vitest'

import type { SubtitleDocument } from '../core/types'
import { projectSelectedCues, resolveSelection } from './selection'

const doc = {
  cues: [
    { id: 'a', startMs: 0, endMs: 1000, text: 'first' },
    { id: 'b', startMs: 1000, endMs: 2000, text: 'second' },
    { id: 'c', startMs: 2000, endMs: 3000, text: 'third' },
    { id: 'd', startMs: 3000, endMs: 4000, text: 'fourth' },
  ],
} as unknown as Pick<SubtitleDocument, 'cues'>

describe('selection helpers', () => {
  it('maps selected cue ids to 0-based rows and 1-based line numbers', () => {
    expect(resolveSelection(doc, ['c', 'a', 'missing', 'a'], 'c')).toEqual({
      rows: [0, 2],
      lineNumbers: [1, 3],
      activeRow: 2,
      activeLineNumber: 3,
    })
  })

  it('handles empty selection and missing active row', () => {
    expect(resolveSelection(doc, [], null)).toEqual({
      rows: [],
      lineNumbers: [],
      activeRow: null,
      activeLineNumber: null,
    })
    expect(resolveSelection(doc, ['b'], 'missing').activeRow).toBeNull()
  })

  it('projects selected cues with row and lineNumber and optional fields', () => {
    expect(projectSelectedCues(doc, [0, 2])).toEqual([
      { row: 0, lineNumber: 1, id: 'a', startMs: 0, endMs: 1000, text: 'first' },
      { row: 2, lineNumber: 3, id: 'c', startMs: 2000, endMs: 3000, text: 'third' },
    ])
    expect(projectSelectedCues(doc, [1], ['id', 'text'])).toEqual([
      { row: 1, lineNumber: 2, id: 'b', text: 'second' },
    ])
  })
})
