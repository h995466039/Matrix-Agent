/* Dependency-free CSV/TSV preview parser for the Studio IDE.
 *
 * Handles quoted fields, doubled quotes, embedded delimiters/newlines, CRLF
 * and empty cells without eval. Row/column limits keep large files bounded and
 * report truncation to the UI.
 */

export type DelimitedKind = 'csv' | 'tsv'

export const TABLE_MAX_ROWS = 500
export const TABLE_MAX_COLUMNS = 32

export interface DelimitedTable {
  delimiter: ',' | '\t'
  rows: string[][]
  columns: number
  totalRows: number
  totalColumns: number
  truncated: boolean
  truncatedRows: boolean
  truncatedColumns: boolean
  maxRows: number
  maxColumns: number
  unterminatedQuote: boolean
}

export function delimitedKindForPath(filePath: string): DelimitedKind | null {
  const base = filePath.slice(filePath.lastIndexOf('/') + 1).toLowerCase()
  const dot = base.lastIndexOf('.')
  if (dot < 0) return null
  const ext = base.slice(dot + 1)
  if (ext === 'csv') return 'csv'
  if (ext === 'tsv') return 'tsv'
  return null
}

export interface ParseDelimitedOptions {
  maxRows?: number
  maxColumns?: number
}

export function parseDelimited(
  text: string,
  kind: DelimitedKind,
  options: ParseDelimitedOptions = {},
): DelimitedTable {
  const maxRows = Math.max(1, Math.floor(options.maxRows ?? TABLE_MAX_ROWS))
  const maxColumns = Math.max(1, Math.floor(options.maxColumns ?? TABLE_MAX_COLUMNS))
  const delimiter: ',' | '\t' = kind === 'tsv' ? '\t' : ','
  const rows: string[][] = []
  let totalRows = 0
  let totalColumns = 0
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let atFieldStart = true
  let recordStarted = false
  let unterminatedQuote = false

  const commitRow = () => {
    row.push(field)
    totalRows += 1
    if (row.length > totalColumns) totalColumns = row.length
    if (rows.length < maxRows) {
      rows.push(row.length > maxColumns ? row.slice(0, maxColumns) : row)
    }
    row = []
    field = ''
    atFieldStart = true
    recordStarted = false
  }

  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          recordStarted = true
          i += 2
          continue
        }
        inQuotes = false
        recordStarted = true
        i += 1
        continue
      }
      if (ch === '\r') {
        i += text[i + 1] === '\n' ? 2 : 1
        field += '\n'
        recordStarted = true
        continue
      }
      field += ch
      recordStarted = true
      i += 1
      continue
    }
    if (ch === '"' && atFieldStart) {
      inQuotes = true
      atFieldStart = false
      recordStarted = true
      i += 1
      continue
    }
    if (ch === delimiter) {
      row.push(field)
      field = ''
      atFieldStart = true
      recordStarted = true
      i += 1
      continue
    }
    if (ch === '\r' || ch === '\n') {
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1
      if (recordStarted || row.length > 0 || field.length > 0) {
        commitRow()
      } else {
        atFieldStart = true
      }
      continue
    }
    field += ch
    atFieldStart = false
    recordStarted = true
    i += 1
  }
  if (inQuotes) unterminatedQuote = true
  if (recordStarted || row.length > 0 || field.length > 0) {
    commitRow()
  }

  const truncatedRows = totalRows > maxRows
  const truncatedColumns = totalColumns > maxColumns
  return {
    delimiter,
    rows,
    columns: Math.min(totalColumns, maxColumns),
    totalRows,
    totalColumns,
    truncated: truncatedRows || truncatedColumns,
    truncatedRows,
    truncatedColumns,
    maxRows,
    maxColumns,
    unterminatedQuote,
  }
}
