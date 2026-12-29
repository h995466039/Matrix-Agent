export const WALLPAPER_STORAGE_KEY = 'matrix.studio.wallpaper.v1'
export const DEFAULT_WALLPAPER_OPACITY = 55
export const WALLPAPER_MIN_OPACITY = 0
export const WALLPAPER_MAX_OPACITY = 100

const MAX_SOURCE_BYTES = 20 * 1024 * 1024
const MAX_STORED_DATA_URL_CHARS = 3_000_000
const MAX_WALLPAPER_EDGE = 2560
const ACCEPTED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif'])

export interface WallpaperState {
  imageUrl: string | null
  opacity: number
}

export interface WallpaperWriteResult {
  ok: boolean
  error?: string
}

const DEFAULT_WALLPAPER: WallpaperState = Object.freeze({
  imageUrl: null,
  opacity: DEFAULT_WALLPAPER_OPACITY,
})

function clampOpacity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_WALLPAPER_OPACITY
  return Math.round(
    Math.min(WALLPAPER_MAX_OPACITY, Math.max(WALLPAPER_MIN_OPACITY, value)),
  )
}

function isStoredWallpaperImage(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^data:image\/(?:png|jpeg|webp);base64,/i.test(value) &&
    value.length <= MAX_STORED_DATA_URL_CHARS
  )
}

export function parseWallpaperState(raw: string | null): WallpaperState {
  if (!raw) return DEFAULT_WALLPAPER
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return DEFAULT_WALLPAPER
    const record = parsed as Record<string, unknown>
    return {
      imageUrl: isStoredWallpaperImage(record.imageUrl) ? record.imageUrl : null,
      opacity: clampOpacity(record.opacity),
    }
  } catch {
    return DEFAULT_WALLPAPER
  }
}

function safeStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    return window.localStorage
  } catch {
    return null
  }
}

type WallpaperListener = () => void

let initialized = false
let currentState: WallpaperState = DEFAULT_WALLPAPER
let storageListenerAttached = false
const listeners = new Set<WallpaperListener>()

function notifyWallpaperListeners(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // A broken consumer must not prevent the remaining views from updating.
    }
  }
}

function readStoredWallpaper(storage: Storage | null): WallpaperState {
  if (!storage) return DEFAULT_WALLPAPER
  try {
    return parseWallpaperState(storage.getItem(WALLPAPER_STORAGE_KEY))
  } catch {
    return DEFAULT_WALLPAPER
  }
}

function onStorage(event: StorageEvent): void {
  if (event.key !== WALLPAPER_STORAGE_KEY && event.key !== null) return
  const next = readStoredWallpaper(safeStorage())
  if (
    next.imageUrl === currentState.imageUrl &&
    next.opacity === currentState.opacity
  ) {
    return
  }
  currentState = next
  notifyWallpaperListeners()
}

function ensureInitialized(): void {
  if (initialized) return
  initialized = true
  currentState = readStoredWallpaper(safeStorage())
  if (typeof window !== 'undefined' && !storageListenerAttached) {
    window.addEventListener('storage', onStorage)
    storageListenerAttached = true
  }
}

function commitWallpaper(next: WallpaperState): WallpaperWriteResult {
  ensureInitialized()
  const storage = safeStorage()
  if (!storage) {
    return { ok: false, error: '本地存储不可用，未保存壁纸设置。' }
  }
  try {
    storage.setItem(WALLPAPER_STORAGE_KEY, JSON.stringify(next))
  } catch {
    return {
      ok: false,
      error: '本地存储空间不足，壁纸未更改。请先清除旧壁纸或选择更小的图片。',
    }
  }
  if (
    next.imageUrl !== currentState.imageUrl ||
    next.opacity !== currentState.opacity
  ) {
    currentState = next
    notifyWallpaperListeners()
  }
  return { ok: true }
}

export function getWallpaperSnapshot(): WallpaperState {
  ensureInitialized()
  return currentState
}

export function subscribeWallpaper(listener: WallpaperListener): () => void {
  ensureInitialized()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setWallpaperImage(imageUrl: string | null): WallpaperWriteResult {
  ensureInitialized()
  if (imageUrl !== null && !isStoredWallpaperImage(imageUrl)) {
    return { ok: false, error: '图片格式不受支持或处理后的文件仍然过大。' }
  }
  return commitWallpaper({ ...currentState, imageUrl })
}

export function setWallpaperOpacity(opacity: number): WallpaperWriteResult {
  ensureInitialized()
  return commitWallpaper({ ...currentState, opacity: clampOpacity(opacity) })
}

export function clearWallpaper(): WallpaperWriteResult {
  ensureInitialized()
  return commitWallpaper({ ...currentState, imageUrl: null })
}

export function resetWallpaperToDefaults(): WallpaperWriteResult {
  ensureInitialized()
  return commitWallpaper(DEFAULT_WALLPAPER)
}

export function resetWallpaperControllerForTests(): void {
  if (typeof window !== 'undefined' && storageListenerAttached) {
    window.removeEventListener('storage', onStorage)
  }
  storageListenerAttached = false
  initialized = false
  currentState = DEFAULT_WALLPAPER
  listeners.clear()
}

interface DecodedWallpaper {
  source: CanvasImageSource
  width: number
  height: number
  release: () => void
}

function loadImageElement(file: File): Promise<DecodedWallpaper> {
  const objectUrl = URL.createObjectURL(file)
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.decoding = 'async'
    const cleanup = () => {
      image.removeEventListener('load', handleLoad)
      image.removeEventListener('error', handleError)
    }
    const handleLoad = () => {
      cleanup()
      resolve({
        source: image,
        width: image.naturalWidth,
        height: image.naturalHeight,
        release: () => URL.revokeObjectURL(objectUrl),
      })
    }
    const handleError = () => {
      cleanup()
      URL.revokeObjectURL(objectUrl)
      reject(new Error('无法读取这张图片，请换一张 PNG、JPEG 或 WebP 图片。'))
    }
    image.addEventListener('load', handleLoad, { once: true })
    image.addEventListener('error', handleError, { once: true })
    image.src = objectUrl
  })
}

async function decodeWallpaper(file: File): Promise<DecodedWallpaper> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file)
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      }
    } catch {
      // Fall through to the Image decoder for formats or environments without
      // a complete createImageBitmap implementation.
    }
  }
  return loadImageElement(file)
}

function encodeWallpaper(
  decoded: DecodedWallpaper,
): { dataUrl: string; width: number; height: number } {
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  if (!context) throw new Error('当前环境无法处理图片，请换一张较小的壁纸。')
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'

  const longest = Math.max(decoded.width, decoded.height)
  if (!longest) throw new Error('图片尺寸无效，请换一张图片。')
  let scale = Math.min(1, MAX_WALLPAPER_EDGE / longest)

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const width = Math.max(1, Math.round(decoded.width * scale))
    const height = Math.max(1, Math.round(decoded.height * scale))
    canvas.width = width
    canvas.height = height
    context.clearRect(0, 0, width, height)
    context.drawImage(decoded.source, 0, 0, width, height)
    let dataUrl: string
    try {
      dataUrl = canvas.toDataURL('image/webp', 0.9)
    } catch {
      throw new Error('浏览器无法编码这张图片，请换一张 PNG、JPEG 或 WebP 图片。')
    }
    if (dataUrl.length <= MAX_STORED_DATA_URL_CHARS) {
      return { dataUrl, width, height }
    }
    scale *= 0.78
  }

  throw new Error('图片细节过多，压缩后仍超出本机存储限制，请换一张较小的壁纸。')
}

/**
 * Convert a local wallpaper to a bounded WebP data URL before storing it.
 * The original file never leaves the device.
 */
export async function prepareWallpaperFile(file: File): Promise<string> {
  if (!ACCEPTED_TYPES.has(file.type)) {
    throw new Error('仅支持 PNG、JPEG、WebP 或 AVIF 图片。')
  }
  if (file.size > MAX_SOURCE_BYTES) {
    throw new Error('图片超过 20 MB，请先缩小后再选择。')
  }
  const decoded = await decodeWallpaper(file)
  try {
    return encodeWallpaper(decoded).dataUrl
  } finally {
    decoded.release()
  }
}
