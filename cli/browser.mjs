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
]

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

  throw new UsageError(`未知 browser 子命令：${sub}`)
}
