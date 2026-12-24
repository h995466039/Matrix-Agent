import { stripVTControlCharacters } from 'node:util'
import { deriveAgentToken } from '../auth.js'

const MASK = '[REDACTED]'
const credential = /((?:\b(?:[\w-]{1,64}[-_])?(?:api[-_]?key|(?:auth|access|refresh|id|session)?[-_]?token|pass(?:word|wd)|(?:client[-_]?)?secret|private[-_]?key|authorization|cookie)|密码|口令|密钥|令牌)["'`]?\s*(?:[:=：]|=>)\s*)(?:"(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$)|`[^`]*(?:`|$)|(?:Bearer\s+|Basic\s+)?(?:\[REDACTED\]|[^\s,;&"'`<>}\]]+))/gi

function stablePrefix(text: string, authToken?: string): string {
  const suffix = text.match(/(?:<\w*|-----[A-Z ]*|\b[a-z][\w+.-]{0,31}:\/\/[^\s\/@]+:[^\s\/@]*|\b(?:sk-|gh[pousr]_|github_pat_|AKIA|eyJ)[\w.-]*)$/i)
  if (suffix) text = text.slice(0, suffix.index)
  const tokens = authToken ? [authToken, deriveAgentToken(authToken)] : []
  for (const token of tokens) {
    if (!token) continue
    for (let start = Math.max(0, text.length - token.length + 1); start < text.length; start++) {
      if (token.startsWith(text.slice(start))) return text.slice(0, start)
    }
  }
  return text
}

export function redactPublicText(text: string, authToken?: string, streaming = false): string {
  const unstyled = stripVTControlCharacters(text).replaceAll('\0', '')
  const clean = streaming ? stablePrefix(unstyled, authToken) : unstyled
  const agentToken = authToken ? deriveAgentToken(authToken) : ''
  const masked = authToken
    ? clean.replaceAll(authToken, MASK).replaceAll(agentToken, MASK)
    : clean
  return masked
    .replace(/<(think|thinking|reasoning|analysis)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK)
    .replace(/(\b[a-z][\w+.-]{0,31}:\/\/)[^\s\/@]+:[^\s\/@]*@/gi, `$1${MASK}@`)
    .replace(/(\b(?:set-cookie|cookie)\s*:\s*)[^\r\n]*/gi, `$1${MASK}`)
    .replace(credential, `$1${MASK}`)
    .replace(/(\b(?:Bearer|Basic)\s+)[\w.~+/=-]+/gi, `$1${MASK}`)
    .replace(/\b(?:sk-[\w-]{10,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, MASK)
}
