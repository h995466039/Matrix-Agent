import type { TestCaseResult, TestCaseStatus } from './types.js'

interface MutableCase {
  suite: string
  name: string
  status: TestCaseStatus
  durationMs: number
  errorTrace?: string
  order: number
}

interface FailureCapture {
  title: string
  mode: 'jest' | 'pytest' | 'vitest'
  lines: string[]
}

const ANSI_PATTERN = /\u001b\[[0-9;]*m/g
const MAX_CASES = 200
const MAX_TRACE_LINES = 40
const MAX_TRACE_CHARS = 4000
const SUMMARY_HINT = /(?:^|[\r\n])\s*(?:[#ℹ]\s*(?:tests|suites|pass|fail|skipped|todo)\b|(?:Test Files|Tests|Snapshots|Time)\b|Ran \d+ tests?\b)|\b\d+\s+(?:passed|failed|skipped)\b/i

/**
 * Real PI/DSH/OpenCode runs stream JSON protocol lines whose tool results may
 * contain the test runner output as escaped or nested strings. Expand those
 * textual values into real lines before looking for summaries or cases.
 */
export function expandTestOutputLines(lines: string[]): string[] {
  const output: string[] = []
  const push = (value: string) => {
    for (const part of value.split(/\r?\n/)) output.push(part)
  }
  const collect = (value: unknown, depth: number) => {
    if (depth > 8 || value == null) return
    if (typeof value === 'string') {
      if (SUMMARY_HINT.test(value)) push(value)
      else if (/^[\[{]/.test(value.trim())) {
        try { collect(JSON.parse(value), depth + 1) } catch { /* plain text */ }
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1)
      return
    }
    if (typeof value === 'object') {
      for (const item of Object.values(value as Record<string, unknown>)) collect(item, depth + 1)
    }
  }
  for (const raw of lines) {
    if (!raw) continue
    output.push(raw)
    let parsedJson = false
    if (/^[\[{]/.test(raw.trim())) {
      try {
        collect(JSON.parse(raw), 0)
        parsedJson = true
      } catch { /* non-JSON log line */ }
    }
    if (!parsedJson && /\\[nr]/.test(raw)) push(raw.replace(/\\r\\n|\\n|\\r/g, '\n'))
  }
  return output
}

function cleanLine(value: string): string {
  return value.replace(ANSI_PATTERN, '').replace(/\\[rn]/g, ' ').trimEnd()
}

function splitSuiteAndName(
  raw: string,
  currentSuite: string,
): { suite: string; name: string } {
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  const parts = cleaned
    .split(/\s+>\s+|\s+›\s+|\s+»\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length > 1) {
    const first = parts[0]!
    if (/[./\\]/.test(first) || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(first)) {
      return {
        suite: parts.slice(0, -1).join(' > '),
        name: parts[parts.length - 1]!,
      }
    }
    return {
      suite: parts.slice(0, -1).join(' > ') || currentSuite,
      name: parts[parts.length - 1]!,
    }
  }
  return { suite: currentSuite, name: cleaned }
}

function trailingDuration(value: string): number {
  const match = value.match(/(?:\(|\s)([\d.]+)\s*ms\)?\s*$/i)
  return match ? Math.round(Number(match[1])) : 0
}

function stripDuration(value: string): string {
  return value.replace(/\s*\(?[\d.]+\s*ms\)?\s*$/i, '').trim()
}

function mergeTrace(existing: string | undefined, incoming: string): string {
  const merged = [existing, incoming].filter(Boolean).join('\n')
  return merged.length > MAX_TRACE_CHARS ? merged.slice(0, MAX_TRACE_CHARS) : merged
}

export function parseTestCases(lines: string[]): TestCaseResult[] {
  const cases = new Map<string, MutableCase>()
  let currentSuite = ''
  let capture: FailureCapture | null = null

  const upsert = (
    suite: string,
    name: string,
    status: TestCaseStatus,
    durationMs = 0,
    trace?: string,
  ) => {
    if (!name || cases.size >= MAX_CASES) return
    const key = `${suite}::${name}`
    const existing = cases.get(key)
    if (!existing) {
      cases.set(key, {
        suite,
        name,
        status,
        durationMs,
        ...(trace ? { errorTrace: trace } : {}),
        order: cases.size,
      })
      return
    }
    if (status === 'failed' && existing.status !== 'failed') existing.status = 'failed'
    if (durationMs > 0 && existing.durationMs === 0) existing.durationMs = durationMs
    if (trace) existing.errorTrace = mergeTrace(existing.errorTrace, trace)
  }

  const finishCapture = () => {
    if (!capture) return
    const trace = capture.lines.join('\n').trim()
    const { suite, name } = splitSuiteAndName(capture.title, currentSuite)
    let target: MutableCase | undefined
    for (const candidate of cases.values()) {
      if (
        candidate.name === name ||
        candidate.name.endsWith(` ${name}`) ||
        name.endsWith(candidate.name)
      ) {
        target = candidate
        break
      }
    }
    if (target) {
      if (trace) target.errorTrace = mergeTrace(target.errorTrace, trace)
      target.status = 'failed'
    } else if (name) {
      upsert(suite, name, 'failed', 0, trace || undefined)
    }
    capture = null
  }

  for (const rawLine of expandTestOutputLines(lines)) {
    const line = cleanLine(rawLine)
    for (const part of line.split('\n')) {
      const trimmed = part.trim()
      if (!trimmed) {
        if (capture) capture.lines.push('')
        continue
      }

      if (/^(PASS|FAIL)\s+\S+\.(?:test|spec)\.[cm]?[jt]sx?\s*$/i.test(trimmed)) {
        finishCapture()
        const match = trimmed.match(/^(?:PASS|FAIL)\s+(.+)$/i)
        if (match) currentSuite = match[1]!.trim()
        continue
      }
      if (/^(Test Files|Tests|Snapshots|Time|Ran all test suites|short test summary info)(?:\s|:|$)/i.test(trimmed)) {
        finishCapture()
        continue
      }
      if (/^=+\s*(FAILURES|short test summary info)\s*=*$/i.test(trimmed)) {
        finishCapture()
        continue
      }

      const bullet = trimmed.match(/^(✓|✔|✗|×|✕)\s+(.+)$/)
      if (bullet) {
        finishCapture()
        const status: TestCaseStatus = ['✗', '×', '✕'].includes(bullet[1]!)
          ? 'failed'
          : 'passed'
        const withoutDuration = stripDuration(bullet[2]!)
        const { suite, name } = splitSuiteAndName(withoutDuration, currentSuite)
        upsert(suite, name, status, trailingDuration(bullet[2]!))
        continue
      }

      const pytestCase = trimmed.match(
        /^(\S+\.py)::([\w[\].,:/\\-]+)\s+(PASSED|FAILED|SKIPPED|ERROR|XFAIL|XPASS)\b/i,
      )
      if (pytestCase) {
        finishCapture()
        const status: TestCaseStatus =
          pytestCase[3]!.toUpperCase() === 'FAILED' || pytestCase[3]!.toUpperCase() === 'ERROR'
            ? 'failed'
            : pytestCase[3]!.toUpperCase() === 'SKIPPED'
              ? 'skipped'
              : 'passed'
        upsert(pytestCase[1]!, pytestCase[2]!.replace(/\[[^\]]*\]$/, ''), status)
        continue
      }

      const pytestSection = trimmed.match(/^_{3,}\s*(.+?)\s*_{3,}$/)
      if (pytestSection) {
        finishCapture()
        const parts = pytestSection[1]!.split('::')
        capture = { title: parts[parts.length - 1]!, mode: 'pytest', lines: [] }
        continue
      }

      const goCase = trimmed.match(
        /^---\s+(PASS|FAIL|SKIP):\s+(\S+)\s+\(([\d.]+)s\)/,
      )
      if (goCase) {
        finishCapture()
        const status: TestCaseStatus =
          goCase[1]! === 'FAIL' ? 'failed' : goCase[1]! === 'SKIP' ? 'skipped' : 'passed'
        upsert('go test', goCase[2]!, status, Math.round(Number(goCase[3]!) * 1000))
        continue
      }

      const cargoCase = trimmed.match(/^test\s+([\w:]+)\s+\.\.\.\s+(ok|FAILED|ignored)/i)
      if (cargoCase) {
        finishCapture()
        const status: TestCaseStatus =
          cargoCase[2]!.toLowerCase() === 'failed'
            ? 'failed'
            : cargoCase[2]!.toLowerCase() === 'ignored'
              ? 'skipped'
              : 'passed'
        upsert('cargo test', cargoCase[1]!, status)
        continue
      }

      const tapCase = trimmed.match(
        /^(not ok|ok)\s+\d+\s*-?\s*(.+?)(?:\s+#\s+(SKIP|TODO).*)?$/i,
      )
      if (tapCase) {
        finishCapture()
        const status: TestCaseStatus =
          tapCase[1]!.toLowerCase() === 'not ok'
            ? 'failed'
            : tapCase[3]!
              ? 'skipped'
              : 'passed'
        upsert('node:test', tapCase[2]!.trim(), status)
        continue
      }

      const jestFailure = trimmed.match(/^●\s+(.+)$/)
      if (jestFailure) {
        finishCapture()
        capture = { title: jestFailure[1]!, mode: 'jest', lines: [] }
        continue
      }

      const vitestFailure = trimmed.match(/^(?:FAIL|×)\s+(.+)$/)
      if (vitestFailure && /[>›]/.test(vitestFailure[1]!)) {
        finishCapture()
        capture = { title: vitestFailure[1]!, mode: 'vitest', lines: [] }
        continue
      }

      if (capture && capture.lines.length < MAX_TRACE_LINES) {
        capture.lines.push(trimmed)
      }
    }
  }
  finishCapture()

  return [...cases.values()]
    .sort((left, right) => left.order - right.order)
    .map((item, index) => ({
      id: `TEST-${index + 1}`,
      suite: item.suite || 'tests',
      name: item.name,
      status: item.status,
      durationMs: item.durationMs,
      ...(item.errorTrace ? { errorTrace: item.errorTrace } : {}),
    }))
}

export function countTestCases(cases: TestCaseResult[]): {
  passed: number
  failed: number
  skipped: number
} {
  let passed = 0
  let failed = 0
  let skipped = 0
  for (const item of cases) {
    if (item.status === 'failed') failed += 1
    else if (item.status === 'skipped') skipped += 1
    else passed += 1
  }
  return { passed, failed, skipped }
}
