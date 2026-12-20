import { describe, expect, it } from 'vitest'

import type { CoreState, SubtitleDocument } from '../core/types'
import { normalizeCoreCommands, verifyUpdateCueCommands } from './commandValidation'

const cue = {
  id: 'cue-1',
  layer: 0,
  startMs: 0,
  endMs: 1000,
  style: 'Default',
  actor: '',
  marginL: 0,
  marginR: 0,
  marginV: 0,
  effect: '',
  text: 'old',
  comment: false,
  extra: {},
}

const doc = {
  format: 'ass',
  sourceName: 'test.ass',
  revision: 1,
  scriptInfo: {},
  styles: [{ id: 'style-1', name: 'Default' }],
  cues: [cue],
  passthroughSections: [],
  attachments: [],
  extradata: [],
  properties: {},
} as unknown as SubtitleDocument

describe('normalizeCoreCommands', () => {
  it('normalizes updateCue commands including shorthand and numeric ids', () => {
    expect(
      normalizeCoreCommands(
        [
          { type: 'updateCue', id: 'cue-1', patch: { text: 'new', startMs: '1200' } },
          { id: 'cue-1', text: 'shorthand' },
          { type: 'updateCue', row: 0, patch: { actor: 'A' } },
        ],
        doc,
      ),
    ).toEqual([
      { type: 'updateCue', id: 'cue-1', patch: { text: 'new', startMs: 1200 } },
      { type: 'updateCue', id: 'cue-1', patch: { text: 'shorthand' } },
      { type: 'updateCue', id: 'cue-1', patch: { actor: 'A' } },
    ])
  })

  it('drops placeholder default fields when a real update field is present', () => {
    expect(
      normalizeCoreCommands(
        [
          {
            type: 'updateCue',
            id: 'cue-1',
            patch: {
              layer: 0,
              startMs: 0,
              endMs: 0,
              style: '',
              actor: '',
              marginL: 0,
              marginR: 0,
              marginV: 0,
              effect: '',
              comment: false,
              text: 'new text',
            },
          },
        ],
        doc,
      ),
    ).toEqual([{ type: 'updateCue', id: 'cue-1', patch: { text: 'new text' } }])

    expect(
      normalizeCoreCommands(
        [
          {
            type: 'updateCue',
            id: 'cue-1',
            patch: { startMs: 2000, endMs: 3000, text: '' },
          },
        ],
        doc,
      ),
    ).toEqual([{ type: 'updateCue', id: 'cue-1', patch: { startMs: 2000, endMs: 3000 } }])

    // 单字段明确清零/清空仍允许
    expect(
      normalizeCoreCommands([{ type: 'updateCue', id: 'cue-1', patch: { style: '' } }], doc),
    ).toEqual([{ type: 'updateCue', id: 'cue-1', patch: { style: '' } }])
  })

  it('parses JSON string input and rejects malformed commands with clear errors', () => {
    expect(
      normalizeCoreCommands(
        JSON.stringify([{ type: 'updateCue', id: 'cue-1', patch: { text: 'x' } }]),
        doc,
      ),
    ).toHaveLength(1)
    expect(() => normalizeCoreCommands([], doc)).toThrow('commands 不能为空')
    expect(() => normalizeCoreCommands([{ type: 'updateCue', patch: { text: 'x' } }], doc)).toThrow(
      '缺少有效的 id',
    )
    expect(() =>
      normalizeCoreCommands([{ type: 'updateCue', id: 'missing', patch: { text: 'x' } }], doc),
    ).toThrow('找不到 id=missing')
    expect(() => normalizeCoreCommands([{ type: 'updateCue', id: 'cue-1' }], doc)).toThrow(
      '缺少 patch 对象',
    )
    expect(() =>
      normalizeCoreCommands([{ type: 'updateCue', id: 'cue-1', patch: { unknown: 1 } }], doc),
    ).toThrow('没有可识别字段')
    expect(() => normalizeCoreCommands([{ type: 'deleteCues', ids: ['missing'] }], doc)).toThrow(
      '找不到 id=missing',
    )
    expect(() =>
      normalizeCoreCommands([{ type: 'moveCues', ids: ['cue-1'], direction: 2 }], doc),
    ).toThrow('direction 必须是 -1 或 1')
    expect(() => normalizeCoreCommands([{ type: 'bogus' }], doc)).toThrow('不支持的命令类型')
  })
})

describe('verifyUpdateCueCommands', () => {
  const nextState = (text: string): CoreState =>
    ({
      document: { ...doc, cues: [{ ...cue, text }] },
      canUndo: true,
      canRedo: false,
      undoLabel: 'edit',
      redoLabel: '',
      selected: [],
      activeId: null,
      textSelection: { pos: 0, start: 0, end: 0 },
      runtime: 'typescript',
    }) as CoreState

  it('returns updated cue ids when the patch is applied', () => {
    const commands = normalizeCoreCommands(
      [{ type: 'updateCue', id: 'cue-1', patch: { text: 'new' } }],
      doc,
    )
    expect(verifyUpdateCueCommands(commands, nextState('new'))).toEqual(['cue-1'])
  })

  it('throws when the core did not actually apply the patch', () => {
    const commands = normalizeCoreCommands(
      [{ type: 'updateCue', id: 'cue-1', patch: { text: 'new' } }],
      doc,
    )
    expect(() => verifyUpdateCueCommands(commands, nextState('old'))).toThrow('未生效')
  })
})
