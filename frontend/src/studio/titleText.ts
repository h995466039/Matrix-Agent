/**
 * One-line display title cleanup shared by tabs, sidebar sessions and the
 * conversation header. Pure helper with no runtime imports.
 */

export function cleanTitle(text: string | null | undefined): string {
  const raw = (text ?? '')
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean)
  if (!raw) return ''
  const cleaned = raw
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/(^|\s)[*_](\S[^*_]*?)[*_](?=\s|$)/g, '$1$2')
    .trim()
  return cleaned || raw
}
