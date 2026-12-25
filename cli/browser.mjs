import fs from 'node:fs'
import path from 'node:path'
import { CliError, UsageError } from './errors.mjs'
import { assertAllowedFlags, hasFlag, singleFlag } from './args.mjs'
import { formatTable, truncate } from './format.mjs'
import { redactString } from './redact.mjs'
import {
  enc,
  itemsFrom,
  newIdempotencyKey,
  parseEnumFlag,
  parseIntegerFlag,
  parseUnsignedFlag,
  requireNoExtra,
  requirePositional,
} from './studio-common.mjs'

const BROWSER_SUBCOMMANDS = [
  'tabs',
  'snapshot',
  'click',
  'fill',
  'navigate',
  'screenshot',
  'eval',
  'records',
  'annotate',
  'downloads',
  'offline',
  'headers',
  'media',
  'storage',
  'device',
]

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const STORAGE_KEY_MAX = 512
const STORAGE_VALUE_MAX_BYTES = 32 * 1024
const MAX_HEADERS = 50
const DEFAULT_VIEWPORT = { width: 1280, height: 800 }

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function browserBase(ctx, browserId) {
  return ctx.agentMode
    ? `/studio/agent-control/browser/${enc(browserId)}`
    : `/studio/browsers/${enc(browserId)}`
}

function browserIdFromItem(item) {
  const raw = asObject(item)
  return raw.browserId ?? raw.id ?? raw.browser?.browserId ?? raw.browser?.id ?? null
}

async function resolveBrowserId(ctx) {
  const flag = singleFlag(ctx.flags, '--browser')
  if (flag !== undefined) {
    const value = flag.trim()
    if (!value) throw new UsageError('--browser 不能为空')
    return value
  }
  const envValue =
    typeof ctx.env?.MATRIX_BROWSER_ID === 'string' ? ctx.env.MATRIX_BROWSER_ID.trim() : ''
  if (envValue) return envValue
  if (ctx.agentMode) {
    const result = await ctx.client.get('/studio/agent-control/browser')
    const candidates = itemsFrom(result)
      .map((item) => ({
        id: browserIdFromItem(item),
        state: item?.state ?? item?.browser?.state ?? null,
      }))
      .filter((entry) => Boolean(entry.id))
    const chosen = candidates.find((entry) => entry.state === 'open') ?? candidates[0] ?? null
    if (!chosen) {
      throw new CliError('当前工作区没有可用的浏览器会话', {
        exitCode: 1,
        code: 'BROWSER_NOT_FOUND',
      })
    }
    return chosen.id
  }
  throw new UsageError('operator 模式需要 --browser <id>（或设置 MATRIX_BROWSER_ID）')
}

async function fetchBrowser(ctx, browserId) {
  const result = await ctx.client.get(browserBase(ctx, browserId))
  const raw = asObject(result)
  return raw.browser && typeof raw.browser === 'object' ? raw.browser : raw
}

async function resolveTabId(ctx, browserId) {
  const flag = singleFlag(ctx.flags, '--tab')
  if (flag !== undefined) {
    const value = flag.trim()
    if (!value) throw new UsageError('--tab 不能为空')
    return value
  }
  const browser = await fetchBrowser(ctx, browserId)
  const tabs = Array.isArray(browser.tabs) ? browser.tabs : []
  const active = tabs.find((tab) => tab?.active) ?? tabs[0] ?? null
  const tabId =
    browser.activeTabId ?? active?.tabId ?? active?.id ?? browser.tabId ?? null
  if (!tabId) {
    throw new CliError(`浏览器 ${browserId} 没有可用的标签页`, {
      exitCode: 1,
      code: 'BROWSER_TAB_NOT_FOUND',
    })
  }
  return String(tabId)
}

async function postAction(ctx, browserId, action, payload) {
  const result = await ctx.client.post(
    `${browserBase(ctx, browserId)}/actions`,
    { action, ...payload },
    { idempotencyKey: newIdempotencyKey() },
  )
  const raw = asObject(result)
  return {
    ...raw,
    ...(raw.browserId === undefined ? { browserId } : {}),
    ...(raw.action === undefined ? { action } : {}),
  }
}

function actionHuman(data, action, browserId) {
  const resultValue =
    data?.result !== undefined
      ? data.result
      : data?.actionResult !== undefined
        ? data.actionResult
        : undefined
  const lines = [`已执行 ${action}（浏览器 ${browserId}）`]
  if (data?.snapshot && typeof data.snapshot === 'object') {
    lines.push(`返回快照: revision ${data.snapshot.snapshotRevision ?? '-'}`)
  }
  if (resultValue !== undefined) {
    let preview
    try {
      preview = typeof resultValue === 'string' ? resultValue : JSON.stringify(resultValue)
    } catch {
      preview = String(resultValue)
    }
    lines.push(`结果: ${truncate(preview, 200)}`)
  }
  return lines.join('\n')
}

function parseCoordinate(raw, flagName) {
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new UsageError(`${flagName} 必须是数字`)
  return value
}

function parseNumberFlag(flags, name, options = {}) {
  const raw = singleFlag(flags, name)
  if (raw === undefined) return undefined
  const text = String(raw).trim()
  if (text === '' || !Number.isFinite(Number(text))) throw new UsageError(`${name} 必须是数字`)
  const value = Number(text)
  if (options.min !== undefined && value < options.min) {
    throw new UsageError(`${name} 必须在 ${options.min}–${options.max} 之间`)
  }
  if (options.max !== undefined && value > options.max) {
    throw new UsageError(`${name} 必须在 ${options.min}–${options.max} 之间`)
  }
  return value
}

function parseBooleanFlagPresence(flags, name) {
  const raw = singleFlag(flags, name)
  if (raw === undefined) return undefined
  return raw !== 'false'
}

function parseHeaderEntries(args) {
  if (args.length === 0) {
    throw new UsageError('browser headers set 需要至少一个 <name:value> 参数')
  }
  const headers = {}
  for (const entry of args) {
    const text = String(entry)
    const colon = text.indexOf(':')
    if (colon <= 0) {
      throw new UsageError(`请求头格式无效（需要 <name:value>）：${text}`)
    }
    const name = text.slice(0, colon).trim()
    const value = text.slice(colon + 1).trim()
    if (!name || name.length > 200 || !HEADER_NAME_PATTERN.test(name)) {
      throw new UsageError(`请求头名称无效：${name || '(空)'}`)
    }
    if (value.length > 2000) {
      throw new UsageError(`请求头 ${name} 的值超过 2000 字符`)
    }
    if (/[\r\n\u0000]/.test(value)) {
      throw new UsageError(`请求头 ${name} 的值不能包含 CR/LF/NUL`)
    }
    headers[name] = value
  }
  if (Object.keys(headers).length > MAX_HEADERS) {
    throw new UsageError(`最多允许设置 ${MAX_HEADERS} 个请求头`)
  }
  return headers
}

function parseStorageValue(raw) {
  const text = String(raw)
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function validateStorageKey(raw) {
  const key = String(raw ?? '')
  if (key.length === 0 || key.length > STORAGE_KEY_MAX || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new UsageError(`--key 必须是 1–${STORAGE_KEY_MAX} 个非控制字符`)
  }
  return key
}

function previewValue(value) {
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  return truncate(String(text ?? ''), 160)
}

function renderSnapshotNodes(nodes) {
  const lines = []
  let visited = 0
  const MAX_LINES = 160
  let truncatedOutput = false
  const walk = (list, depth) => {
    if (!Array.isArray(list)) return
    for (const node of list) {
      if (visited >= MAX_LINES) {
        truncatedOutput = true
        return
      }
      if (!node || typeof node !== 'object') continue
      visited += 1
      const markers = []
      if (node.disabled) markers.push('disabled')
      if (node.checked === true) markers.push('checked')
      if (node.focused) markers.push('focused')
      const nameText =
        node.name !== undefined && node.name !== null && String(node.name) !== ''
          ? truncate(String(node.name), 64)
          : ''
      const valueText =
        node.value !== undefined && node.value !== null && String(node.value) !== ''
          ? ` = ${truncate(String(node.value), 40)}`
          : ''
      const role = node.role ?? node.tagName ?? '-'
      lines.push(
        `${'  '.repeat(Math.min(depth, 12))}${node.ref ?? '-'} [${role}] ${nameText}${valueText}${markers.length > 0 ? ` (${markers.join(',')})` : ''}`.trimEnd(),
      )
      if (Array.isArray(node.children) && node.children.length > 0) {
        walk(node.children, depth + 1)
      }
    }
  }
  walk(nodes, 0)
  if (truncatedOutput) lines.push(`… 其余节点请使用 --json 查看`)
  return lines
}

export async function cmdBrowser(ctx) {
  const sub = ctx.positionals[0]
  const args = ctx.positionals.slice(1)
  if (!sub) {
    throw new UsageError(
      `browser 需要子命令：${BROWSER_SUBCOMMANDS.join('|')}；运行 matrix browser --help 查看用法`,
    )
  }
  if (!BROWSER_SUBCOMMANDS.includes(sub)) {
    throw new UsageError(`未知 browser 子命令：${sub}`)
  }

  if (sub === 'tabs') {
    assertAllowedFlags(ctx.flags, ['--browser'])
    requireNoExtra(args, 'browser tabs')
    const browserId = await resolveBrowserId(ctx)
    const browser = await fetchBrowser(ctx, browserId)
    const tabs = Array.isArray(browser.tabs) ? browser.tabs : []
    const activeTabId =
      browser.activeTabId ??
      tabs.find((tab) => tab?.active)?.tabId ??
      tabs.find((tab) => tab?.active)?.id ??
      null
    const data = {
      browserId,
      activeTabId,
      state: browser.state ?? null,
      url: browser.url ?? null,
      title: browser.title ?? null,
      tabs,
    }
    const human =
      tabs.length === 0
        ? `浏览器 ${browserId} 当前没有标签页`
        : formatTable(
            ['', '标签页', '标题', 'URL', '加载', '标注'],
            tabs.map((tab) => {
              const tabId = tab?.tabId ?? tab?.id ?? '-'
              return [
                tabId === activeTabId || tab?.active ? '*' : '',
                tabId,
                truncate(tab?.title ?? '', 32) || '-',
                truncate(tab?.url ?? '', 48) || '-',
                tab?.loading ? '中' : '',
                tab?.annotationsCount ?? '',
              ]
            }),
          )
    return { data, human }
  }

  if (sub === 'snapshot') {
    assertAllowedFlags(ctx.flags, ['--browser', '--tab', '--depth', '--max-nodes'])
    requireNoExtra(args, 'browser snapshot')
    const browserId = await resolveBrowserId(ctx)
    const tabId = singleFlag(ctx.flags, '--tab')
    const depth = parseIntegerFlag(ctx.flags, '--depth', { min: 1, max: 20 })
    const maxNodes = parseIntegerFlag(ctx.flags, '--max-nodes', { min: 1, max: 1000 })
    const query = {}
    if (tabId !== undefined && tabId.trim()) query.tabId = tabId.trim()
    if (depth !== undefined) query.depth = depth
    if (maxNodes !== undefined) query.maxNodes = maxNodes
    const result = await ctx.client.get(`${browserBase(ctx, browserId)}/snapshot`, { query })
    const raw = asObject(result)
    const snapshot = raw.snapshot && typeof raw.snapshot === 'object' ? raw.snapshot : raw
    const data = { ...asObject(snapshot), browserId: snapshot.browserId ?? browserId }
    const nodes = Array.isArray(data.nodes) ? data.nodes : []
    const annotations = Array.isArray(data.annotations) ? data.annotations : []
    const lines = [
      `快照 ${data.browserId} · tab ${data.tabId ?? '-'} · revision ${data.snapshotRevision ?? '-'} · 节点 ${nodes.length} · truncated=${Boolean(data.truncated)}`,
    ]
    if (annotations.length > 0) lines.push(`标注: ${annotations.length} 条`)
    lines.push(...renderSnapshotNodes(nodes))
    return { data, human: lines.join('\n') }
  }

  if (sub === 'click') {
    assertAllowedFlags(ctx.flags, ['--browser', '--ref', '--selector', '--x', '--y'])
    requireNoExtra(args, 'browser click')
    const browserId = await resolveBrowserId(ctx)
    const ref = singleFlag(ctx.flags, '--ref')
    const selector = singleFlag(ctx.flags, '--selector')
    const xRaw = singleFlag(ctx.flags, '--x')
    const yRaw = singleFlag(ctx.flags, '--y')
    const kinds = [ref !== undefined, selector !== undefined, xRaw !== undefined || yRaw !== undefined].filter(Boolean).length
    if (kinds !== 1) {
      throw new UsageError('browser click 需要且只能提供 --ref、--selector 或 --x/--y 之一')
    }
    let payload
    if (ref !== undefined) {
      if (!ref.trim()) throw new UsageError('--ref 不能为空')
      payload = { elementRef: ref.trim() }
    } else if (selector !== undefined) {
      if (!selector.trim()) throw new UsageError('--selector 不能为空')
      payload = { selector: selector.trim() }
    } else {
      if (xRaw === undefined || yRaw === undefined) {
        throw new UsageError('browser click 使用坐标时需要同时提供 --x 与 --y')
      }
      payload = { x: parseCoordinate(xRaw, '--x'), y: parseCoordinate(yRaw, '--y') }
    }
    const data = await postAction(ctx, browserId, 'click', payload)
    return { data, human: actionHuman(data, 'click', browserId) }
  }

  if (sub === 'fill') {
    assertAllowedFlags(ctx.flags, ['--browser', '--ref', '--selector', '--value'])
    requireNoExtra(args, 'browser fill')
    const browserId = await resolveBrowserId(ctx)
    const ref = singleFlag(ctx.flags, '--ref')
    const selector = singleFlag(ctx.flags, '--selector')
    if ((ref === undefined) === (selector === undefined)) {
      throw new UsageError('browser fill 需要 --ref <elementRef> 或 --selector <css>（二选一）')
    }
    const value = singleFlag(ctx.flags, '--value')
    if (value === undefined) throw new UsageError('缺少必需选项 --value')
    let payload
    if (ref !== undefined) {
      if (!ref.trim()) throw new UsageError('--ref 不能为空')
      payload = { elementRef: ref.trim(), value }
    } else {
      if (!selector.trim()) throw new UsageError('--selector 不能为空')
      payload = { selector: selector.trim(), value }
    }
    const data = await postAction(ctx, browserId, 'fill', payload)
    return { data, human: actionHuman(data, 'fill', browserId) }
  }

  if (sub === 'navigate') {
    assertAllowedFlags(ctx.flags, ['--browser', '--url'])
    const browserId = await resolveBrowserId(ctx)
    const urlFlag = singleFlag(ctx.flags, '--url')
    const positional = args[0]
    if (urlFlag !== undefined && positional !== undefined) {
      throw new UsageError('browser navigate 的 URL 只能通过 --url 或位置参数提供一次')
    }
    if (urlFlag !== undefined) requireNoExtra(args, 'browser navigate')
    else requireNoExtra(args.slice(1), 'browser navigate')
    const url = String(urlFlag ?? positional ?? '').trim()
    if (!url) throw new UsageError('browser navigate 需要 --url <url> 或位置参数 <url>')
    const data = await postAction(ctx, browserId, 'navigate', { url })
    return { data, human: actionHuman(data, 'navigate', browserId) }
  }

  if (sub === 'screenshot') {
    assertAllowedFlags(ctx.flags, ['--browser', '--out', '--tab'])
    requireNoExtra(args, 'browser screenshot')
    const browserId = await resolveBrowserId(ctx)
    const out = singleFlag(ctx.flags, '--out')
    const tab = singleFlag(ctx.flags, '--tab')
    const query = tab !== undefined && tab.trim() ? { tabId: tab.trim() } : {}
    const binary = await ctx.client.getBinary(`${browserBase(ctx, browserId)}/screenshot`, {
      query,
      accept: 'image/*',
    })
    if (out !== undefined) {
      if (!out.trim()) throw new UsageError('--out 不能为空')
      try {
        const resolved = path.resolve(out)
        fs.mkdirSync(path.dirname(resolved), { recursive: true })
        fs.writeFileSync(resolved, binary.buffer)
      } catch (error) {
        throw new CliError(
          `无法写入截图文件：${error instanceof Error ? error.message : String(error)}`,
          { exitCode: 1, code: 'FILE_WRITE_FAILED' },
        )
      }
      const data = {
        browserId,
        saved: true,
        out,
        bytes: binary.bytes,
        contentType: binary.contentType,
      }
      return {
        data,
        human: `截图已保存: ${out}（${binary.bytes} 字节${binary.contentType ? ` · ${binary.contentType}` : ''}）`,
      }
    }
    if (ctx.json) {
      return {
        data: {
          browserId,
          bytes: binary.bytes,
          contentType: binary.contentType,
          base64: binary.buffer.toString('base64'),
        },
      }
    }
    if (typeof ctx.stdout?.write === 'function') {
      ctx.stdout.write(binary.buffer)
    }
    return {
      streamed: true,
      data: {
        browserId,
        bytes: binary.bytes,
        contentType: binary.contentType,
        streamed: true,
      },
    }
  }

  if (sub === 'eval') {
    assertAllowedFlags(ctx.flags, ['--browser', '--expression', '--await-promise'])
    const browserId = await resolveBrowserId(ctx)
    const expressionFlag = singleFlag(ctx.flags, '--expression')
    let expression
    if (expressionFlag !== undefined) {
      requireNoExtra(args, 'browser eval')
      expression = expressionFlag
    } else {
      expression = requirePositional(args, 0, '<expression>')
      requireNoExtra(args.slice(1), 'browser eval')
    }
    if (!String(expression).trim()) throw new UsageError('browser eval 表达式不能为空')
    const data = await postAction(ctx, browserId, 'eval', {
      expression: String(expression),
      ...(hasFlag(ctx.flags, '--await-promise') ? { awaitPromise: true } : {}),
    })
    return { data, human: actionHuman(data, 'eval', browserId) }
  }

  if (sub === 'records') {
    assertAllowedFlags(ctx.flags, ['--browser', '--kind', '--after', '--limit'])
    requireNoExtra(args, 'browser records')
    const browserId = await resolveBrowserId(ctx)
    const kind = parseEnumFlag(ctx.flags, '--kind', ['all', 'console', 'network'], {
      defaultValue: 'all',
    })
    const after = parseUnsignedFlag(ctx.flags, '--after')
    const limit = parseIntegerFlag(ctx.flags, '--limit', { min: 1, max: 500 })
    const query = { kind }
    if (after !== undefined) query.after = after
    if (limit !== undefined) query.limit = limit
    const result = await ctx.client.get(`${browserBase(ctx, browserId)}/records`, { query })
    const raw = asObject(result)
    let items = Array.isArray(raw.items)
      ? raw.items
      : Array.isArray(raw.records)
        ? raw.records
        : Array.isArray(result)
          ? result
          : []
    if (items.length === 0) {
      const consoleItems = Array.isArray(raw.console)
        ? raw.console
        : Array.isArray(raw.consoleRecords)
          ? raw.consoleRecords
          : []
      const networkItems = Array.isArray(raw.network)
        ? raw.network
        : Array.isArray(raw.networkRecords)
          ? raw.networkRecords
          : []
      if (kind === 'console') items = consoleItems
      else if (kind === 'network') items = networkItems
      else if (consoleItems.length > 0 || networkItems.length > 0) {
        items = [
          ...consoleItems.map((item) => ({ kind: 'console', ...asObject(item) })),
          ...networkItems.map((item) => ({ kind: 'network', ...asObject(item) })),
        ]
      }
    }
    const data = {
      ...raw,
      browserId: raw.browserId ?? browserId,
      kind: raw.kind ?? kind,
      items,
    }
    const human =
      items.length === 0
        ? `浏览器 ${browserId} 暂无记录`
        : formatTable(
            ['类型', '时间', '摘要'],
            items.slice(0, 30).map((item) => {
              const entry = asObject(item)
              const entryKind = entry.kind ?? entry.type ?? entry.level ?? kind
              const time = entry.timestamp ?? entry.createdAt ?? entry.at ?? entry.time ?? '-'
              const summary =
                typeof entry.summary === 'string'
                  ? entry.summary
                  : entry.kind === 'network' || entry.method || entry.url
                    ? `${entry.method ?? ''} ${entry.url ?? ''}`.trim()
                    : entry.text ?? entry.message ?? JSON.stringify(entry)
              return [
                truncate(String(entryKind ?? '-'), 16),
                truncate(String(time ?? '-'), 28),
                truncate(redactString(String(summary ?? ''), ctx.token), 100) || '-',
              ]
            }),
          ) + (items.length > 30 ? `\n… 其余 ${items.length - 30} 条记录请使用 --json` : '')
    return { data, human }
  }

  if (sub === 'annotate') {
    assertAllowedFlags(ctx.flags, ['--browser', '--tab', '--body', '--ref', '--url'])
    requireNoExtra(args, 'browser annotate')
    const browserId = await resolveBrowserId(ctx)
    const body = singleFlag(ctx.flags, '--body')
    if (body === undefined || !body.trim()) throw new UsageError('browser annotate 需要 --body <text>')
    const ref = singleFlag(ctx.flags, '--ref')
    const url = singleFlag(ctx.flags, '--url')
    const tabId = await resolveTabId(ctx, browserId)
    const payload = {
      body,
      ...(url !== undefined && url.trim() ? { url: url.trim() } : {}),
      ...(ref !== undefined && ref.trim() ? { selectedRef: ref.trim() } : {}),
    }
    const result = await ctx.client.post(
      `${browserBase(ctx, browserId)}/tabs/${enc(tabId)}/annotations`,
      payload,
      { idempotencyKey: newIdempotencyKey() },
    )
    const raw = asObject(result)
    const annotation = raw.annotation ?? raw
    const data = { browserId, tabId, annotation }
    return {
      data,
      human: `已添加标注 ${annotation?.id ?? '-'}（浏览器 ${browserId} · tab ${tabId}）`,
    }
  }

  if (sub === 'downloads') {
    assertAllowedFlags(ctx.flags, ['--browser'])
    requireNoExtra(args, 'browser downloads')
    const browserId = await resolveBrowserId(ctx)
    const result = await ctx.client.get(`${browserBase(ctx, browserId)}/downloads`)
    const raw = asObject(result)
    const items = Array.isArray(raw.items) ? raw.items : Array.isArray(result) ? result : []
    const data = { ...raw, browserId: raw.browserId ?? browserId, items }
    const human =
      items.length === 0
        ? `浏览器 ${browserId} 暂无下载记录`
        : formatTable(
            ['ID', '文件名', '状态', '字节', 'URL'],
            items.slice(0, 30).map((item) => {
              const entry = asObject(item)
              const bytes =
                entry.bytes === null || entry.bytes === undefined ? '-' : String(entry.bytes)
              return [
                truncate(String(entry.id ?? '-'), 24),
                truncate(String(entry.suggestedFilename ?? '-'), 32),
                String(entry.state ?? '-'),
                bytes,
                truncate(redactString(String(entry.url ?? '-'), ctx.token), 60),
              ]
            }),
          ) + (items.length > 30 ? `\n… 其余 ${items.length - 30} 条记录请使用 --json` : '')
    return { data, human }
  }

  if (sub === 'offline') {
    assertAllowedFlags(ctx.flags, ['--browser'])
    const mode = args[0]
    if (mode !== 'on' && mode !== 'off') {
      throw new UsageError('browser offline 需要 on 或 off')
    }
    requireNoExtra(args.slice(1), 'browser offline')
    const browserId = await resolveBrowserId(ctx)
    const offline = mode === 'on'
    const data = { ...(await postAction(ctx, browserId, 'setOffline', { offline })), offline }
    return {
      data,
      human: `离线模式已${offline ? '开启' : '关闭'}（浏览器 ${browserId}）`,
    }
  }

  if (sub === 'headers') {
    assertAllowedFlags(ctx.flags, ['--browser'])
    const mode = args[0]
    if (mode !== 'set' && mode !== 'clear') {
      throw new UsageError('browser headers 需要 set <name:value>... 或 clear')
    }
    let headers
    if (mode === 'set') {
      headers = parseHeaderEntries(args.slice(1))
    } else {
      requireNoExtra(args.slice(1), 'browser headers clear')
      headers = {}
    }
    const browserId = await resolveBrowserId(ctx)
    const data = await postAction(ctx, browserId, 'setHeaders', { headers })
    const names = Object.keys(headers).sort()
    const human =
      mode === 'set'
        ? `已设置 ${names.length} 个请求头（浏览器 ${browserId}）：${names.join(', ')}`
        : `已清除请求头（浏览器 ${browserId}）`
    return { data, human }
  }

  if (sub === 'media') {
    assertAllowedFlags(ctx.flags, ['--browser', '--color-scheme', '--reduced-motion'])
    requireNoExtra(args, 'browser media')
    const colorScheme = parseEnumFlag(ctx.flags, '--color-scheme', [
      'dark',
      'light',
      'no-preference',
    ])
    const reducedMotion = parseEnumFlag(ctx.flags, '--reduced-motion', ['reduce', 'no-preference'])
    if (colorScheme === undefined && reducedMotion === undefined) {
      throw new UsageError('browser media 需要至少提供 --color-scheme 或 --reduced-motion')
    }
    const payload = {
      ...(colorScheme === undefined ? {} : { colorScheme }),
      ...(reducedMotion === undefined ? {} : { reducedMotion }),
    }
    const browserId = await resolveBrowserId(ctx)
    const data = await postAction(ctx, browserId, 'setMedia', payload)
    const summary = [
      colorScheme === undefined ? null : `color-scheme=${colorScheme}`,
      reducedMotion === undefined ? null : `reduced-motion=${reducedMotion}`,
    ]
      .filter(Boolean)
      .join(' · ')
    return {
      data,
      human: `媒体模拟已更新：${summary}（浏览器 ${browserId}）`,
    }
  }

  if (sub === 'storage') {
    assertAllowedFlags(ctx.flags, ['--browser', '--area', '--key', '--value'])
    const operation = args[0]
    if (operation !== 'get' && operation !== 'set' && operation !== 'clear') {
      throw new UsageError('browser storage 需要 get、set 或 clear')
    }
    requireNoExtra(args.slice(1), `browser storage ${operation}`)
    const area = parseEnumFlag(ctx.flags, '--area', ['local', 'session'], { required: true })
    const keyRaw = singleFlag(ctx.flags, '--key')
    const valueRaw = singleFlag(ctx.flags, '--value')
    if (operation !== 'clear' && keyRaw === undefined) {
      throw new UsageError(`browser storage ${operation} 需要 --key <k>`)
    }
    const key = operation === 'clear' ? undefined : validateStorageKey(keyRaw)
    if (operation === 'set' && valueRaw === undefined) {
      throw new UsageError('browser storage set 需要 --value <v>')
    }
    const action =
      operation === 'get'
        ? area === 'local'
          ? 'storageLocalGet'
          : 'storageSessionGet'
        : operation === 'set'
          ? area === 'local'
            ? 'storageLocalSet'
            : 'storageSessionSet'
          : area === 'local'
            ? 'storageLocalClear'
            : 'storageSessionClear'
    let payload = {}
    let parsedValue
    if (operation === 'get') {
      payload = { key }
    } else if (operation === 'set') {
      parsedValue = parseStorageValue(valueRaw)
      let bytes
      try {
        bytes = Buffer.byteLength(
          typeof parsedValue === 'string' ? parsedValue : JSON.stringify(parsedValue),
          'utf8',
        )
      } catch {
        bytes = Number.POSITIVE_INFINITY
      }
      if (!Number.isFinite(bytes)) {
        throw new UsageError('browser storage set 的 --value 必须可 JSON 序列化')
      }
      if (bytes > STORAGE_VALUE_MAX_BYTES) {
        throw new UsageError(`browser storage set 的值超过 ${STORAGE_VALUE_MAX_BYTES} 字节上限`)
      }
      payload = { key, value: parsedValue }
    }
    const browserId = await resolveBrowserId(ctx)
    const data = {
      ...(await postAction(ctx, browserId, action, payload)),
      area,
      operation,
      ...(key === undefined ? {} : { key }),
      ...(operation === 'set' ? { value: parsedValue } : {}),
    }
    const resultValue = data.result !== undefined ? data.result : data.actionResult
    let human
    if (operation === 'get') {
      const resultObj = asObject(resultValue)
      if (resultObj.found === false) {
        human = `存储 ${area}[${key}] 未设置（浏览器 ${browserId}）`
      } else if (resultValue === undefined) {
        human = `已读取存储 ${area}[${key}]（浏览器 ${browserId}）`
      } else {
        const valueText =
          'value' in resultObj ? previewValue(resultObj.value) : previewValue(resultValue)
        human = `存储 ${area}[${key}] = ${valueText}（浏览器 ${browserId}）`
      }
    } else if (operation === 'set') {
      const resultObj = asObject(resultValue)
      human = `已写入存储 ${area}[${key}]${
        typeof resultObj.bytes === 'number' ? `（${resultObj.bytes} 字节）` : ''
      }（浏览器 ${browserId}）`
    } else {
      human = `已清空存储区域 ${area}（浏览器 ${browserId}）`
    }
    return { data, human }
  }

  if (sub === 'device') {
    const mode = args[0]
    if (mode === 'set') {
      assertAllowedFlags(ctx.flags, [
        '--browser',
        '--width',
        '--height',
        '--scale',
        '--mobile',
        '--touch',
        '--user-agent',
      ])
      requireNoExtra(args.slice(1), 'browser device set')
      const width = parseIntegerFlag(ctx.flags, '--width', { required: true, min: 50, max: 8192 })
      const height = parseIntegerFlag(ctx.flags, '--height', { required: true, min: 50, max: 8192 })
      const scale = parseNumberFlag(ctx.flags, '--scale', { min: 0.1, max: 5 })
      const isMobile = parseBooleanFlagPresence(ctx.flags, '--mobile')
      const hasTouch = parseBooleanFlagPresence(ctx.flags, '--touch')
      const userAgentRaw = singleFlag(ctx.flags, '--user-agent')
      const payload = { width, height }
      if (scale !== undefined) payload.deviceScaleFactor = scale
      if (isMobile !== undefined) payload.isMobile = isMobile
      if (hasTouch !== undefined) payload.hasTouch = hasTouch
      if (userAgentRaw !== undefined) {
        const userAgent = String(userAgentRaw).trim()
        if (!userAgent) throw new UsageError('--user-agent 不能为空')
        if (userAgent.length > 1000 || /[\u0000-\u001f\u007f]/.test(userAgent)) {
          throw new UsageError('--user-agent 不合法（最多 1000 字符，不能含控制字符）')
        }
        payload.userAgent = userAgent
      }
      const browserId = await resolveBrowserId(ctx)
      const data = await postAction(ctx, browserId, 'setDevice', payload)
      const summary = [
        `${width}x${height}`,
        scale === undefined ? null : `scale=${scale}`,
        isMobile === undefined ? null : `mobile=${String(isMobile)}`,
        hasTouch === undefined ? null : `touch=${String(hasTouch)}`,
        userAgentRaw === undefined ? null : 'userAgent=自定义',
      ]
        .filter(Boolean)
        .join(' · ')
      return {
        data,
        human: `设备模拟已设置：${summary}（浏览器 ${browserId}）`,
      }
    }
    if (mode === 'clear') {
      assertAllowedFlags(ctx.flags, ['--browser'])
      requireNoExtra(args.slice(1), 'browser device clear')
      const browserId = await resolveBrowserId(ctx)
      const browser = await fetchBrowser(ctx, browserId)
      const viewport = asObject(browser.viewport)
      const width =
        Number.isInteger(viewport.width) && viewport.width >= 50 && viewport.width <= 8192
          ? viewport.width
          : DEFAULT_VIEWPORT.width
      const height =
        Number.isInteger(viewport.height) && viewport.height >= 50 && viewport.height <= 8192
          ? viewport.height
          : DEFAULT_VIEWPORT.height
      const payload = {
        width,
        height,
        deviceScaleFactor: 1,
        isMobile: false,
        hasTouch: false,
        userAgent: '',
      }
      const data = { ...(await postAction(ctx, browserId, 'setDevice', payload)), reset: true }
      return {
        data,
        human: `设备模拟已重置为 ${width}x${height}（scale=1 · mobile=false · touch=false，浏览器 ${browserId}）`,
      }
    }
    throw new UsageError('browser device 需要 set 或 clear')
  }

  throw new UsageError(`未知 browser 子命令：${sub}`)
}
