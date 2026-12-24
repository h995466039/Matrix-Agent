const SENSITIVE_KEYS = /^(?:token|authToken|accessToken|refreshToken|authorization|password|passwd|secret|apiKey|credentialRef|x-relay-token)$/i
const PATH_KEYS = new Set([
  'path',
  'worktreeRoot',
  'worktree_root',
  'worktreePath',
  'worktree_path',
  'worktree',
  'cwd',
  'resolvedCommand',
  'root',
  'dir',
  'dataDir',
  'data_dir',
])

export function isAbsolutePath(value) {
  return (
    typeof value === 'string' &&
    (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/'))
  )
}

export function redactPath(value) {
  if (!isAbsolutePath(value)) return value
  const normalized = value.replace(/^\\\\\?\\/, '')
  const parts = normalized.split(/[\\/]+/).filter(Boolean)
  const last = parts[parts.length - 1]
  return last ? `…/${last}` : '…/'
}

export function redactString(value, token = '') {
  if (typeof value !== 'string') return value
  let out = value
  if (token) {
    out = out.split(token).join('***')
    try {
      const encoded = encodeURIComponent(token)
      if (encoded !== token) out = out.split(encoded).join('***')
    } catch {
      // ignore malformed token encodings
    }
  }
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***')
  out = out.replace(/[A-Za-z]:[\\/][^\s"'<>|,;]*/g, (match) => redactPath(match))
  out = out.replace(/\\\\[^\s"'<>|,;]+/g, (match) => redactPath(match))
  out = out.replace(
    /(^|[\s"'=(])(\/(?:Users|home|root|tmp|private|var|opt|mnt|srv|workspace|workspaces|data|etc)\/[^\s"'<>),;]+)/g,
    (_match, prefix, pathValue) => prefix + redactPath(pathValue),
  )
  return out
}

export function sanitizeValue(value, token = '') {
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, token))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEYS.test(key)) {
        out[key] = entry === undefined || entry === null ? entry : '***'
        continue
      }
      if (typeof entry === 'string' && PATH_KEYS.has(key) && isAbsolutePath(entry)) {
        out[key] = redactPath(entry)
        continue
      }
      out[key] = sanitizeValue(entry, token)
    }
    return out
  }
  if (typeof value === 'string') return redactString(value, token)
  return value
}

export function redactUrlForDisplay(rawUrl, token = '') {
  try {
    const url = new URL(rawUrl)
    url.username = ''
    url.password = ''
    url.hash = ''
    url.search = ''
    return redactString(url.toString().replace(/\/+$/, ''), token)
  } catch {
    return redactString(String(rawUrl ?? ''), token)
  }
}
