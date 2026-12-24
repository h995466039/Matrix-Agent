function charWidth(char) {
  const code = char.codePointAt(0) ?? 0
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff)
  ) {
    return 2
  }
  return 1
}

export function displayWidth(value) {
  let width = 0
  for (const char of String(value)) width += charWidth(char)
  return width
}

function padEndWidth(value, width) {
  const text = String(value)
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)))
}

export function formatTable(headers, rows) {
  const safeHeaders = headers.map((item) => String(item).replace(/\s+/g, ' '))
  const safeRows = rows.map((row) =>
    row.map((cell) => String(cell ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ')),
  )
  const widths = safeHeaders.map((header, index) => {
    let width = displayWidth(header)
    for (const row of safeRows) width = Math.max(width, displayWidth(row[index] ?? ''))
    return width
  })
  const line = (cells) => cells.map((cell, index) => padEndWidth(cell, widths[index])).join('  ').trimEnd()
  const separator = widths.map((width) => '-'.repeat(Math.max(1, width))).join('  ')
  return [line(safeHeaders), separator, ...safeRows.map(line)].join('\n')
}

export function truncate(value, max = 120) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

export function shortHash(value) {
  const text = String(value ?? '')
  return text.length > 10 ? text.slice(0, 10) : text
}
