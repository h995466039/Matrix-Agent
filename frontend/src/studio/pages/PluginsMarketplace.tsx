import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  AlertTriangle,
  BookOpen,
  Braces,
  Download,
  FlaskConical,
  Loader2,
  Lock,
  Package,
  Plug,
  RefreshCw,
  Rocket,
  RotateCcw,
  Search,
  ShieldCheck,
  Siren,
  Sparkles,
  Store,
  Trash2,
} from 'lucide-react'
import { request, write } from '../../features/studio/p2/p2Api'
import { useStudioActions } from '../store'
import { errorText } from '../types'
import { Pill, PrefSwitch, formatDateTime, type PillTone } from './ui'
import './plugins.css'

/* -------------------------------------------------------------------------- */
/* API types & helpers                                                        */
/* -------------------------------------------------------------------------- */

interface PluginSkillCapability {
  key: string
  name: string
  description: string
}

interface PluginMcpPresetCapability {
  key: string
  name: string
  transport: string
  url: string
  description: string
  requiresSetup: boolean
}

interface PluginResource {
  type: 'skill' | 'mcp_server'
  id: string
  key: string
  name: string
  status: 'active' | 'disabled' | 'modified' | 'missing'
  enabled: boolean
  version: number | null
}

interface InstalledPluginState {
  id: string
  pluginKey: string
  name: string
  description: string
  category: string
  categoryLabel: string
  tags: string[]
  version: string
  author: string
  icon: string
  permissions: string[]
  capabilities: {
    skills: PluginSkillCapability[]
    mcpPresets: PluginMcpPresetCapability[]
  }
  skillCount: number
  mcpPresetCount: number
  enabled: boolean
  revision: number
  installedAt: string
  updatedAt: string
  installedVersion: string
  latestVersion: string
  updateAvailable: boolean
  resources: PluginResource[]
}

interface PluginCatalogItem {
  pluginKey: string
  name: string
  description: string
  category: string
  categoryLabel: string
  tags: string[]
  version: string
  author: string
  icon: string
  permissions: string[]
  capabilities: {
    skills: PluginSkillCapability[]
    mcpPresets: PluginMcpPresetCapability[]
  }
  skillCount: number
  mcpPresetCount: number
  installed: boolean
  enabled: boolean | null
  installedState: InstalledPluginState | null
}

interface PluginCategory {
  id: string
  label: string
}

interface PluginsCatalogResponse {
  items: PluginCatalogItem[]
  categories: PluginCategory[]
  total: number
  installedCount: number
  mode?: string
  execution?: string
}

interface UninstallResult {
  removed: boolean
  pluginId: string
  pluginKey: string
  removedResources: Array<{ type: string; id: string; key: string; name: string }>
  preservedResources: Array<{ type: string; id: string; key: string; name: string; reason: string }>
}

type StatusFilter = 'all' | 'installed' | 'uninstalled' | 'enabled' | 'disabled'

const CATALOG_API = {
  list: () => request<PluginsCatalogResponse>('/studio/plugins/catalog'),
  install: (pluginKey: string) =>
    write<{ item: InstalledPluginState }>('POST', '/studio/plugins/install', { pluginKey }),
  setEnabled: (pluginId: string, expectedVersion: number, enabled: boolean) =>
    write<{ item: InstalledPluginState }>(
      'PATCH',
      `/studio/plugins/${encodeURIComponent(pluginId)}`,
      { expectedVersion, enabled },
    ),
  uninstall: (pluginId: string, expectedVersion: number) =>
    write<UninstallResult>(
      'DELETE',
      `/studio/plugins/${encodeURIComponent(pluginId)}?expectedVersion=${expectedVersion}`,
    ),
}

const PERMISSION_LABELS: Record<string, string> = {
  'skills:install': '写入技能库',
  'mcp:preset': '添加停用的 MCP 预设',
}

const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'installed', label: '已安装' },
  { value: 'uninstalled', label: '未安装' },
  { value: 'enabled', label: '已启用' },
  { value: 'disabled', label: '已停用' },
]

function pluginGlyph(icon: string): ReactNode {
  switch (icon) {
    case 'shield':
      return <ShieldCheck size={22} />
    case 'braces':
      return <Braces size={22} />
    case 'flask':
      return <FlaskConical size={22} />
    case 'rocket':
      return <Rocket size={22} />
    case 'siren':
      return <Siren size={22} />
    case 'book':
      return <BookOpen size={22} />
    default:
      return <Package size={22} />
  }
}

function resourceStatusMeta(
  type: PluginResource['type'],
  status: PluginResource['status'],
): { label: string; tone: PillTone } {
  if (status === 'active') return { label: '已启用', tone: 'ok' }
  if (status === 'modified') return { label: '已修改 · 保留', tone: 'info' }
  if (status === 'missing') return { label: '已删除', tone: 'warn' }
  return type === 'mcp_server'
    ? { label: '预设停用', tone: 'muted' }
    : { label: '已停用', tone: 'muted' }
}

function findResource(
  item: PluginCatalogItem,
  type: PluginResource['type'],
  key: string,
): PluginResource | null {
  return item.installedState?.resources.find((res) => res.type === type && res.key === key) ?? null
}

function pluralResources(parts: { skills: number; mcp: number }): string {
  const chunks: string[] = []
  if (parts.skills > 0) chunks.push(`${parts.skills} 个技能`)
  if (parts.mcp > 0) chunks.push(`${parts.mcp} 个 MCP 预设`)
  return chunks.join('、')
}

/* -------------------------------------------------------------------------- */
/* Component                                                                  */
/* -------------------------------------------------------------------------- */

export default function PluginsMarketplace() {
  const actions = useStudioActions()
  const [catalog, setCatalog] = useState<PluginsCatalogResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [busy, setBusy] = useState('')
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const loadSeq = useRef(0)

  const loadCatalog = useCallback(
    async (quiet = false) => {
      const seq = ++loadSeq.current
      if (!quiet) setLoading(true)
      try {
        const data = await CATALOG_API.list()
        if (seq !== loadSeq.current) return
        setCatalog({
          items: Array.isArray(data.items) ? data.items : [],
          categories: Array.isArray(data.categories) ? data.categories : [],
          total: Number(data.total) || 0,
          installedCount: Number(data.installedCount) || 0,
          mode: data.mode,
          execution: data.execution,
        })
        setError('')
      } catch (caught) {
        if (seq !== loadSeq.current) return
        const message = errorText(caught)
        setError(message)
        if (!quiet) actions.showToast('加载插件目录失败', message, 'error')
      } finally {
        if (seq === loadSeq.current && !quiet) setLoading(false)
      }
    },
    [actions],
  )

  useEffect(() => {
    void loadCatalog()
    return () => {
      loadSeq.current += 1
    }
  }, [loadCatalog])

  const items = useMemo(() => catalog?.items ?? [], [catalog])
  const categories = useMemo<PluginCategory[]>(
    () => (catalog?.categories?.length ? catalog.categories : [{ id: 'all', label: '全部' }]),
    [catalog],
  )
  const executionNote = catalog?.execution ?? '只安装声明式资源，不执行任意代码'

  const filteredItems = useMemo(() => {
    const term = query.trim().toLowerCase()
    return items.filter((item) => {
      if (category !== 'all' && item.category !== category) return false
      if (statusFilter === 'installed' && !item.installed) return false
      if (statusFilter === 'uninstalled' && item.installed) return false
      if (statusFilter === 'enabled' && !(item.installed && item.enabled === true)) return false
      if (statusFilter === 'disabled' && !(item.installed && item.enabled === false)) return false
      if (!term) return true
      const haystack = [
        item.name,
        item.pluginKey,
        item.description,
        item.categoryLabel,
        item.author,
        ...item.tags,
        ...item.capabilities.skills.flatMap((skill) => [skill.name, skill.key, skill.description]),
        ...item.capabilities.mcpPresets.flatMap((preset) => [
          preset.name,
          preset.key,
          preset.description,
        ]),
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(term)
    })
  }, [items, query, category, statusFilter])

  const enabledCount = useMemo(
    () => items.filter((item) => item.installed && item.enabled === true).length,
    [items],
  )
  const installedCount = useMemo(
    () => (catalog ? catalog.installedCount || items.filter((item) => item.installed).length : 0),
    [catalog, items],
  )
  const hasActiveFilters = query.trim().length > 0 || category !== 'all' || statusFilter !== 'all'

  const resetFilters = () => {
    setQuery('')
    setCategory('all')
    setStatusFilter('all')
    setConfirmKey(null)
  }

  const busyLabel = useMemo(() => {
    if (!busy) return ''
    const [kind, key] = busy.split(':', 2) as [string, string]
    if (kind === 'install') {
      const item = items.find((entry) => entry.pluginKey === key)
      return `正在安装「${item?.name ?? key}」…`
    }
    const item = items.find((entry) => entry.installedState?.id === key)
    if (kind === 'toggle') {
      return `${item?.enabled === false ? '正在启用' : '正在停用'}「${item?.name ?? key}」…`
    }
    return `正在卸载「${item?.name ?? key}」…`
  }, [busy, items])

  /* ------------------------------- actions -------------------------------- */

  async function handleInstall(item: PluginCatalogItem) {
    if (busy) return
    setBusy(`install:${item.pluginKey}`)
    setConfirmKey(null)
    try {
      const result = await CATALOG_API.install(item.pluginKey)
      const created = result.item.resources
      const summary = pluralResources({
        skills: created.filter((res) => res.type === 'skill').length,
        mcp: created.filter((res) => res.type === 'mcp_server').length,
      })
      actions.showToast(
        '插件已安装',
        `${item.name} · 已创建 ${summary || '随包资源'}`,
        'ok',
      )
      await loadCatalog(true)
    } catch (caught) {
      actions.showToast('安装失败', errorText(caught), 'error')
      await loadCatalog(true)
    } finally {
      setBusy('')
    }
  }

  async function handleToggle(item: PluginCatalogItem, next: boolean) {
    const state = item.installedState
    if (!state || busy) return
    setBusy(`toggle:${state.id}`)
    try {
      const result = await CATALOG_API.setEnabled(state.id, state.revision, next)
      const liveSkills = result.item.resources.filter(
        (res) => res.type === 'skill' && res.status !== 'missing',
      ).length
      const detail = next
        ? `${liveSkills} 个随包技能已启用${item.mcpPresetCount > 0 ? '；MCP 预设保持停用，需手动启用' : ''}`
        : item.mcpPresetCount > 0
          ? `${liveSkills} 个随包技能与归属的 MCP 预设已同步停用`
          : `${liveSkills} 个随包技能已同步停用`
      actions.showToast(next ? '插件已启用' : '插件已停用', `${item.name} · ${detail}`, 'ok')
      await loadCatalog(true)
    } catch (caught) {
      actions.showToast('操作失败', errorText(caught), 'error')
      await loadCatalog(true)
    } finally {
      setBusy('')
    }
  }

  async function handleUninstall(item: PluginCatalogItem) {
    const state = item.installedState
    if (!state || busy) return
    setBusy(`uninstall:${state.id}`)
    try {
      const result = await CATALOG_API.uninstall(state.id, state.revision)
      setConfirmKey(null)
      const removedText = pluralResources({
        skills: result.removedResources.filter((res) => res.type === 'skill').length,
        mcp: result.removedResources.filter((res) => res.type === 'mcp_server').length,
      })
      const preservedCount = result.preservedResources.length
      const detail =
        preservedCount > 0
          ? `${removedText ? `已移除 ${removedText}` : '未移除随包资源'}；保留 ${preservedCount} 项已修改资源`
          : removedText
            ? `已移除 ${removedText}`
            : '未发现可移除的随包资源'
      actions.showToast('插件已卸载', `${item.name} · ${detail}`, preservedCount > 0 ? 'warn' : 'ok')
      await loadCatalog(true)
    } catch (caught) {
      actions.showToast('卸载失败', errorText(caught), 'error')
      await loadCatalog(true)
    } finally {
      setBusy('')
    }
  }

  /* ------------------------------- rendering ------------------------------- */

  const renderCard = (item: PluginCatalogItem) => {
    const state = item.installedState
    const installed = Boolean(item.installed && state)
    const confirming = confirmKey === item.pluginKey
    const statusText = !installed ? '未安装' : state?.enabled ? '已安装 · 已启用' : '已安装 · 已停用'
    const statusTone: PillTone = !installed ? 'muted' : state?.enabled ? 'ok' : 'muted'
    const installBusy = busy === `install:${item.pluginKey}`
    const toggleBusy = state ? busy === `toggle:${state.id}` : false
    const uninstallBusy = state ? busy === `uninstall:${state.id}` : false
    const titleId = `plg-title-${item.pluginKey}`

    return (
      <article
        key={item.pluginKey}
        className="plg-card"
        data-plugin={item.pluginKey}
        data-installed={installed ? 'true' : 'false'}
        data-enabled={installed ? (state?.enabled ? 'true' : 'false') : undefined}
        aria-labelledby={titleId}
      >
        <header className="plg-card-head">
          <span className="plg-icon" data-icon={item.icon} aria-hidden="true">
            {pluginGlyph(item.icon)}
          </span>
          <div className="plg-title">
            <h3 id={titleId}>{item.name}</h3>
            <small>
              v{item.version} · {item.author} · {item.categoryLabel}
            </small>
          </div>
          <Pill tone={statusTone}>{statusText}</Pill>
        </header>

        <div className="plg-tags">
          <span className="plg-tag plg-tag--cat">{item.categoryLabel}</span>
          {item.tags.map((tag) => (
            <span className="plg-tag" key={tag}>
              #{tag}
            </span>
          ))}
        </div>

        <p className="plg-desc">{item.description}</p>

        <div className="plg-caps-wrap">
          <h4>
            <Sparkles size={13} aria-hidden="true" />
            随包技能 · {item.capabilities.skills.length}
          </h4>
          <ul className="plg-caps" aria-label={`${item.name} 随包技能`}>
            {item.capabilities.skills.map((skill) => {
              const resource = installed ? findResource(item, 'skill', skill.key) : null
              const meta = resource ? resourceStatusMeta('skill', resource.status) : null
              return (
                <li className="plg-cap" key={skill.key}>
                  <span className="plg-cap-icon" data-kind="skill" aria-hidden="true">
                    <Sparkles size={13} />
                  </span>
                  <div className="plg-cap-main">
                    <div className="plg-cap-title">
                      <b>{resource?.name || skill.name}</b>
                      <code>/{skill.key}</code>
                      {meta ? <Pill tone={meta.tone}>{meta.label}</Pill> : null}
                    </div>
                    <small>{skill.description}</small>
                  </div>
                </li>
              )
            })}
          </ul>

          {item.capabilities.mcpPresets.length > 0 ? (
            <>
              <h4>
                <Plug size={13} aria-hidden="true" />
                MCP 预设 · {item.capabilities.mcpPresets.length}
              </h4>
              <ul className="plg-caps" aria-label={`${item.name} MCP 预设`}>
                {item.capabilities.mcpPresets.map((preset) => {
                  const resource = installed ? findResource(item, 'mcp_server', preset.key) : null
                  const meta = resource ? resourceStatusMeta('mcp_server', resource.status) : null
                  return (
                    <li className="plg-cap" key={preset.key}>
                      <span className="plg-cap-icon" data-kind="mcp" aria-hidden="true">
                        <Plug size={13} />
                      </span>
                      <div className="plg-cap-main">
                        <div className="plg-cap-title">
                          <b>{preset.name}</b>
                          <span className="plg-cap-badge">HTTP · 默认停用</span>
                          {meta ? <Pill tone={meta.tone}>{meta.label}</Pill> : null}
                        </div>
                        <small>{preset.description}</small>
                        <code className="plg-cap-url">{preset.url}</code>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </>
          ) : null}
        </div>

        <div className="plg-perms">
          <Lock size={12} aria-hidden="true" />
          {item.permissions.map((permission) => (
            <span key={permission}>{PERMISSION_LABELS[permission] ?? permission}</span>
          ))}
        </div>

        {installed && state ? (
          <div className="plg-installed-meta">
            安装于 {formatDateTime(state.installedAt)} · 修订 {state.revision} ·{' '}
            <code>{state.id}</code>
          </div>
        ) : null}

        <footer className="plg-card-foot">
          {!installed || !state ? (
            <>
              <small className="plg-foot-note">仅写入本地数据库，不下载远程包</small>
              <button
                type="button"
                className="btn primary plg-btn"
                onClick={() => void handleInstall(item)}
                disabled={Boolean(busy)}
                aria-label={`安装插件 ${item.name}`}
              >
                {installBusy ? (
                  <Loader2 className="page-spin" size={14} aria-hidden="true" />
                ) : (
                  <Download size={14} aria-hidden="true" />
                )}
                {installBusy ? '安装中…' : '安装插件'}
              </button>
            </>
          ) : (
            <>
              <div className="plg-toggle">
                <PrefSwitch
                  checked={state.enabled}
                  onChange={(next) => void handleToggle(item, next)}
                  label={`${state.enabled ? '停用' : '启用'}插件 ${item.name}`}
                  disabled={Boolean(busy)}
                  title={
                    state.enabled
                      ? '停用插件：随包技能同步停用，归属的 MCP 预设强制停用'
                      : '启用插件：随包技能恢复启用；MCP 预设不会自动启用'
                  }
                />
                <span>{state.enabled ? '已启用' : '已停用'}</span>
                {toggleBusy ? (
                  <Loader2 className="page-spin" size={13} aria-hidden="true" />
                ) : null}
              </div>
              <div className="plg-card-actions">
                {state.updateAvailable ? (
                  <Pill tone="info">可更新 {state.latestVersion}</Pill>
                ) : null}
                <button
                  type="button"
                  className="btn plg-uninstall"
                  onClick={() => setConfirmKey(item.pluginKey)}
                  disabled={Boolean(busy) || confirming}
                  aria-label={`卸载插件 ${item.name}`}
                  aria-expanded={confirming}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  卸载
                </button>
              </div>
            </>
          )}
        </footer>

        {confirming && installed && state ? (
          <div className="plg-confirm" role="group" aria-label={`确认卸载 ${item.name}`}>
            <p>
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                确认卸载「{item.name}」？未修改的随包技能与停用的 MCP 预设会一并删除；自建或已修改的资源会保留，不会影响你手动创建的内容。
              </span>
            </p>
            <div className="plg-confirm-actions">
              <button
                type="button"
                className="btn"
                onClick={() => setConfirmKey(null)}
                disabled={Boolean(busy)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn plg-danger"
                onClick={() => void handleUninstall(item)}
                disabled={Boolean(busy)}
                aria-label={`确认卸载插件 ${item.name}`}
              >
                {uninstallBusy ? (
                  <Loader2 className="page-spin" size={14} aria-hidden="true" />
                ) : (
                  <Trash2 size={14} aria-hidden="true" />
                )}
                {uninstallBusy ? '卸载中…' : '确认卸载'}
              </button>
            </div>
          </div>
        ) : null}
      </article>
    )
  }

  const renderBody = (): ReactNode => {
    if (loading && !catalog) {
      return (
        <div className="plg-state" role="status" aria-live="polite">
          <Loader2 className="page-spin" size={20} aria-hidden="true" />
          <b>正在加载本地插件目录…</b>
          <span>读取内置声明式清单与已安装记录</span>
        </div>
      )
    }
    if (!catalog) {
      return (
        <div className="plg-state" role="alert">
          <AlertTriangle size={22} aria-hidden="true" />
          <b>无法加载插件目录</b>
          <span>{error || '请确认后端已注册插件市场路由并重试。'}</span>
          <button type="button" className="btn" onClick={() => void loadCatalog()}>
            <RefreshCw size={14} aria-hidden="true" />
            重试
          </button>
        </div>
      )
    }
    return (
      <>
        <div className="plg-toolbar">
          <label className="pref-search plg-search">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setConfirmKey(null)
              }}
              placeholder="搜索插件、技能或标签"
              aria-label="搜索插件、技能或标签"
              autoComplete="off"
            />
          </label>
          <label className="plg-status">
            <span>状态</span>
            <select
              value={statusFilter}
              onChange={(event) => {
                setStatusFilter(event.target.value as StatusFilter)
                setConfirmKey(null)
              }}
              aria-label="按安装状态筛选"
            >
              {STATUS_FILTERS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="icon plg-refresh"
            aria-label="刷新插件目录"
            title="刷新插件目录"
            onClick={() => void loadCatalog(true)}
            disabled={loading || Boolean(busy)}
          >
            <RefreshCw size={15} className={loading ? 'page-spin' : undefined} aria-hidden="true" />
          </button>
        </div>

        <div className="plg-cats" role="group" aria-label="插件分类">
          {categories.map((cat) => {
            const count =
              cat.id === 'all'
                ? items.length
                : items.filter((item) => item.category === cat.id).length
            return (
              <button
                type="button"
                key={cat.id}
                className="plg-cat"
                aria-pressed={category === cat.id}
                onClick={() => {
                  setCategory(cat.id)
                  setConfirmKey(null)
                }}
              >
                {cat.label}
                <span>{count}</span>
              </button>
            )
          })}
        </div>

        <p className="plg-notice" role="note">
          <ShieldCheck size={15} aria-hidden="true" />
          <span>
            本地声明式市场：插件清单内置且只读，接口不接受自定义代码、脚本或外部清单地址，安装与启停都不会执行远程代码或自动连接外部服务。
            启用插件会同步启用随包技能；MCP 预设始终以停用状态安装，需到「MCP 服务器」补全地址与凭据后再手动启用。
          </span>
        </p>

        {error ? (
          <div className="plg-error" role="alert">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>刷新插件目录失败：{error}</span>
            <button
              type="button"
              className="btn"
              onClick={() => void loadCatalog(true)}
              disabled={loading || Boolean(busy)}
            >
              <RefreshCw size={13} aria-hidden="true" />
              重试
            </button>
          </div>
        ) : null}

        <div className="plg-resultbar">
          <span role="status" aria-live="polite">
            显示 <b>{filteredItems.length}</b> / {items.length} 个插件
            {hasActiveFilters ? '（已筛选）' : ''}
          </span>
          <small>{executionNote}</small>
        </div>

        {items.length === 0 ? (
          <div className="plg-empty">
            <Store size={22} aria-hidden="true" />
            <b>本地插件目录为空</b>
            <span>当前后端没有提供内置插件，请稍后重试。</span>
            <button type="button" className="btn" onClick={() => void loadCatalog()}>
              <RefreshCw size={14} aria-hidden="true" />
              重新加载
            </button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="plg-empty">
            <Search size={22} aria-hidden="true" />
            <b>没有匹配的插件</b>
            <span>试试其他关键词，或清除分类与状态筛选。</span>
            <button type="button" className="btn" onClick={resetFilters}>
              <RotateCcw size={14} aria-hidden="true" />
              清除筛选
            </button>
          </div>
        ) : (
          <div className="plg-grid" aria-busy={busy ? true : undefined}>
            {filteredItems.map((item) => renderCard(item))}
          </div>
        )}
      </>
    )
  }

  return (
    <div className="plg-root">
      <div className="plg-content" aria-busy={loading && !catalog ? true : undefined}>
        <header className="plg-head">
          <div className="plg-head-main">
            <span className="plg-head-glyph" aria-hidden="true">
              <Store size={24} />
            </span>
            <div className="plg-head-copy">
              <h2>插件市场</h2>
              <p>把常用技能组合与停用的 MCP 预设打包安装到本地工作区，随时启停或安全卸载。</p>
            </div>
          </div>
          <div className="plg-stats" role="group" aria-label="插件统计">
            <div className="plg-stat">
              <small>已安装</small>
              <b>
                {installedCount}
                <span> / {catalog?.total ?? 0}</span>
              </b>
            </div>
            <div className="plg-stat">
              <small>已启用</small>
              <b>{enabledCount}</b>
            </div>
          </div>
        </header>
        {renderBody()}
      </div>
      <div className="plg-footer">
        <small role="status">
          {busyLabel ? (
            <>
              <Loader2 className="page-spin" size={13} aria-hidden="true" />
              {busyLabel}
            </>
          ) : (
            `本地声明式目录 · 共 ${catalog?.total ?? 0} 个插件 · 已安装 ${installedCount} 个 · 不下载或执行远程代码`
          )}
        </small>
      </div>
    </div>
  )
}
