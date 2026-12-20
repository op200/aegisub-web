import { describe, expect, it } from 'vitest'

import { imageFilesFromClipboard, imageToDataUrl } from './clipboardImage'

function clipboardData(
  files: File[],
  items: Array<{ kind: string; type: string; file: File | null }>,
): DataTransfer {
  return {
    files,
    items: items.map((item) => ({
      kind: item.kind,
      type: item.type,
      getAsFile: () => item.file,
    })),
  } as unknown as DataTransfer
}

describe('clipboardImage', () => {
  it('extracts image files from clipboard items and ignores non-images', () => {
    const png = new File(['x'], 'shot.png', { type: 'image/png' })
    const txt = new File(['hello'], 'note.txt', { type: 'text/plain' })
    const data = clipboardData(
      [],
      [
        { kind: 'string', type: 'text/plain', file: null },
        { kind: 'file', type: 'image/png', file: png },
        { kind: 'file', type: 'text/plain', file: txt },
      ],
    )
    expect(imageFilesFromClipboard(data)).toEqual([png])
  })

  it('falls back to clipboardData.files and builds data URLs', () => {
    const jpg = new File(['y'], 'shot.jpg', { type: 'image/jpeg' })
    const data = clipboardData([jpg], [])
    expect(imageFilesFromClipboard(data)).toEqual([jpg])
    expect(imageToDataUrl({ mimeType: 'image/png', data: 'AQID' })).toBe(
      'data:image/png;base64,AQID',
    )
  })
})
