import {
  annotatedFileName,
  computeAnnotatedOutputSize,
  type ImageAnnotationMark,
} from './imageAnnotation'

const ANNOTATION_COLOR = '#ff5a36'
const ANNOTATION_FILL = 'rgba(255, 90, 54, 0.16)'

function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.decoding = 'async'
    function onLoad() {
      image.removeEventListener('load', onLoad)
      image.removeEventListener('error', onError)
      resolve(image)
    }
    function onError() {
      image.removeEventListener('load', onLoad)
      image.removeEventListener('error', onError)
      reject(new Error('图片加载失败，无法导出标注。'))
    }
    image.addEventListener('load', onLoad)
    image.addEventListener('error', onError)
    image.src = url
  })
}

export interface RenderAnnotatedImageInput {
  url: string
  naturalWidth: number
  naturalHeight: number
  marks: readonly ImageAnnotationMark[]
  sourceFilename: string
}

/**
 * Render the source image plus boxes/pins into a PNG at (possibly downscaled)
 * natural dimensions, returning a File ready for the normal draft upload path.
 */
export async function renderAnnotatedImageFile(
  input: RenderAnnotatedImageInput,
): Promise<File> {
  const image = await loadImageElement(input.url)
  const naturalWidth = image.naturalWidth || input.naturalWidth
  const naturalHeight = image.naturalHeight || input.naturalHeight
  if (!(naturalWidth > 0) || !(naturalHeight > 0)) {
    throw new Error('无法读取图片尺寸，无法导出标注。')
  }
  const output = computeAnnotatedOutputSize(naturalWidth, naturalHeight)
  const canvas = document.createElement('canvas')
  canvas.width = output.width
  canvas.height = output.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建画布，无法导出标注。')

  const scaleX = output.width / naturalWidth
  const scaleY = output.height / naturalHeight
  ctx.drawImage(image, 0, 0, output.width, output.height)

  const baseSize = Math.min(output.width, output.height)
  const radius = Math.min(40, Math.max(8, Math.round(baseSize * 0.018)))
  const stroke = Math.min(8, Math.max(2, Math.round(baseSize * 0.004)))
  const ring = Math.max(2, Math.round(stroke * 0.75))

  const drawBadge = (cx: number, cy: number, label: string) => {
    const minX = Math.min(radius + ring, output.width / 2)
    const maxX = Math.max(minX, output.width - radius - ring)
    const minY = Math.min(radius + ring, output.height / 2)
    const maxY = Math.max(minY, output.height - radius - ring)
    const x = Math.min(Math.max(cx, minX), maxX)
    const y = Math.min(Math.max(cy, minY), maxY)

    ctx.beginPath()
    ctx.arc(x, y, radius + ring, 0, Math.PI * 2)
    ctx.fillStyle = 'rgba(255, 255, 255, 0.96)'
    ctx.fill()
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, Math.PI * 2)
    ctx.fillStyle = ANNOTATION_COLOR
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.font = `600 ${Math.max(10, Math.round(radius * 1.12))}px "Segoe UI", system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(label, x, y + radius * 0.06)
  }

  input.marks.forEach((mark, index) => {
    const label = String(index + 1)
    if (mark.kind === 'pin') {
      drawBadge(mark.x * scaleX, mark.y * scaleY, label)
      return
    }
    const x = mark.x * scaleX
    const y = mark.y * scaleY
    const width = mark.width * scaleX
    const height = mark.height * scaleY
    ctx.fillStyle = ANNOTATION_FILL
    ctx.fillRect(x, y, width, height)
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.94)'
    ctx.lineWidth = stroke + ring * 2
    ctx.strokeRect(x, y, width, height)
    ctx.strokeStyle = ANNOTATION_COLOR
    ctx.lineWidth = stroke
    ctx.strokeRect(x, y, width, height)
    drawBadge(x, y, label)
  })

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => {
      if (result) resolve(result)
      else reject(new Error('导出标注图片失败。'))
    }, 'image/png')
  })
  return new File([blob], annotatedFileName(input.sourceFilename), {
    type: 'image/png',
    lastModified: Date.now(),
  })
}
