import type { ImagePart } from '../agent/types'

export const MAX_PENDING_IMAGES = 4
const MAX_IMAGE_EDGE = 1600
const MAX_RAW_BYTES = 1_500_000

export function imageToDataUrl(image: ImagePart): string {
  return `data:${image.mimeType};base64,${image.data}`
}

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

async function loadImageElement(url: string): Promise<HTMLImageElement> {
  return await new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('无法解析图片'))
    image.src = url
  })
}

function dataUrlToPart(dataUrl: string, mimeType: string): ImagePart | null {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  return { mimeType, data: dataUrl.slice(comma + 1) }
}

/** 从剪贴板粘贴事件中提取图片文件（兼容 items 与 files 两种提供方式） */
export function imageFilesFromClipboard(data: DataTransfer | null): File[] {
  if (!data) return []
  const files: File[] = []
  const items = data.items
  if (items) {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file && (file.type.startsWith('image/') || item.type.startsWith('image/'))) {
        files.push(file)
      }
    }
  }
  if (files.length === 0 && data.files) {
    for (let index = 0; index < data.files.length; index += 1) {
      const file = data.files[index]
      if (file.type.startsWith('image/')) files.push(file)
    }
  }
  return files
}

/** 将剪贴板图片转为 ImagePart；过大的截图会等比缩放到最大边 1600px，控制上下文与存储体积 */
export async function clipboardImageToPart(file: File): Promise<ImagePart | null> {
  const mimeType = file.type.startsWith('image/') ? file.type : 'image/png'
  try {
    if (mimeType === 'image/gif' || mimeType === 'image/svg+xml') {
      return dataUrlToPart(await readFileAsDataUrl(file), mimeType)
    }
    const url = URL.createObjectURL(file)
    try {
      const image = await loadImageElement(url)
      const width = image.naturalWidth || image.width
      const height = image.naturalHeight || image.height
      if (!width || !height) return null
      const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(width, height))
      if (scale === 1 && file.size <= MAX_RAW_BYTES) {
        return dataUrlToPart(await readFileAsDataUrl(file), mimeType)
      }
      const targetWidth = Math.max(1, Math.round(width * scale))
      const targetHeight = Math.max(1, Math.round(height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = targetWidth
      canvas.height = targetHeight
      const context = canvas.getContext('2d')
      if (!context) return null
      context.drawImage(image, 0, 0, targetWidth, targetHeight)
      const outputType = mimeType === 'image/png' ? 'image/png' : 'image/jpeg'
      return dataUrlToPart(canvas.toDataURL(outputType, 0.92), outputType)
    } finally {
      URL.revokeObjectURL(url)
    }
  } catch {
    try {
      return dataUrlToPart(await readFileAsDataUrl(file), mimeType)
    } catch {
      return null
    }
  }
}
