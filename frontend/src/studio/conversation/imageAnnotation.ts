/**
 * Pure helpers for image annotation coordinates, output sizing and notes.
 *
 * Kept free of runtime imports and browser globals so the frontend regression
 * tests can import this module directly with Node's type stripping.
 */

export const MAX_ANNOTATED_IMAGE_EDGE = 2048

export interface ImagePoint {
  x: number
  y: number
}

export interface ImageRectLike {
  left: number
  top: number
  width: number
  height: number
}

export interface ImageAnnotationPin {
  id: string
  kind: 'pin'
  x: number
  y: number
  note: string
}

export interface ImageAnnotationBox {
  id: string
  kind: 'box'
  x: number
  y: number
  width: number
  height: number
  note: string
}

export type ImageAnnotationMark = ImageAnnotationPin | ImageAnnotationBox

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (max < min) return min
  return Math.min(Math.max(value, min), max)
}

/**
 * Map a pointer's viewport coordinates onto the natural image pixel grid.
 * `rect` is the rendered image rectangle (which may be scaled and offset).
 */
export function mapClientPointToImage(
  clientX: number,
  clientY: number,
  rect: ImageRectLike,
  naturalWidth: number,
  naturalHeight: number,
): ImagePoint | null {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !(rect.width > 0) ||
    !(rect.height > 0) ||
    !(naturalWidth > 0) ||
    !(naturalHeight > 0)
  ) {
    return null
  }
  return {
    x: clampNumber(((clientX - rect.left) / rect.width) * naturalWidth, 0, naturalWidth),
    y: clampNumber(((clientY - rect.top) / rect.height) * naturalHeight, 0, naturalHeight),
  }
}

export function normalizeBox(
  start: ImagePoint,
  end: ImagePoint,
): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  }
}

export function clampAnnotationBox(
  box: { x: number; y: number; width: number; height: number },
  naturalWidth: number,
  naturalHeight: number,
): { x: number; y: number; width: number; height: number } {
  const start = {
    x: clampNumber(Math.min(box.x, box.x + box.width), 0, naturalWidth),
    y: clampNumber(Math.min(box.y, box.y + box.height), 0, naturalHeight),
  }
  const end = {
    x: clampNumber(Math.max(box.x, box.x + box.width), 0, naturalWidth),
    y: clampNumber(Math.max(box.y, box.y + box.height), 0, naturalHeight),
  }
  return normalizeBox(start, end)
}

/** Cap the longest edge while preserving the original aspect ratio. */
export function computeAnnotatedOutputSize(
  width: number,
  height: number,
  maxEdge: number = MAX_ANNOTATED_IMAGE_EDGE,
): { width: number; height: number } {
  const safeWidth = Math.max(1, Math.round(Number.isFinite(width) ? width : 1))
  const safeHeight = Math.max(1, Math.round(Number.isFinite(height) ? height : 1))
  const limit =
    Number.isFinite(maxEdge) && maxEdge >= 1
      ? Math.floor(maxEdge)
      : MAX_ANNOTATED_IMAGE_EDGE
  const longest = Math.max(safeWidth, safeHeight)
  if (longest <= limit) return { width: safeWidth, height: safeHeight }
  const scale = limit / longest
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale)),
  }
}

/** Fit an image inside a box while preserving its aspect ratio (allow mild upscaling). */
export function fitImageSize(
  naturalWidth: number,
  naturalHeight: number,
  maxWidth: number,
  maxHeight: number,
  maxScale = 4,
): { width: number; height: number } {
  if (
    !(naturalWidth > 0) ||
    !(naturalHeight > 0) ||
    !(maxWidth > 0) ||
    !(maxHeight > 0)
  ) {
    return { width: 0, height: 0 }
  }
  const safeMaxScale = Number.isFinite(maxScale) && maxScale > 0 ? maxScale : 1
  const scale = Math.min(
    maxWidth / naturalWidth,
    maxHeight / naturalHeight,
    safeMaxScale,
  )
  return {
    width: Math.max(1, Math.round(naturalWidth * scale)),
    height: Math.max(1, Math.round(naturalHeight * scale)),
  }
}

export function annotatedFileName(originalName: string): string {
  const cleaned = (originalName || '').trim().replace(/[\\/]+/g, '-')
  const base = cleaned.replace(/\.[^./\\]+$/, '').trim() || 'image'
  return `annotated-${base}.png`
}

/**
 * Format numbered notes matching the annotation pin/box ordinals. Marks
 * without note text are skipped while keeping their displayed number stable.
 * Returns an empty string when no note was entered.
 */
export function buildAnnotationNotes(
  filename: string,
  marks: readonly ImageAnnotationMark[],
): string {
  const lines: string[] = []
  marks.forEach((mark, index) => {
    const note = mark.note.trim()
    if (!note) return
    lines.push(`${index + 1}. ${note}`)
  })
  if (!lines.length) return ''
  return `图片标注（${filename}）：\n${lines.join('\n')}`
}

/** Append a notes block after existing draft text without replacing it. */
export function appendAnnotationNotes(existingBody: string, notesBlock: string): string {
  const block = notesBlock.trim()
  if (!block) return existingBody
  const existing = existingBody ?? ''
  if (!existing.trim()) return block
  return `${existing.replace(/\s+$/, '')}\n\n${block}`
}
