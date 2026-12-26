import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Check, RotateCcw, Search, X } from 'lucide-react'
import type { StudioFontScale } from '../../types'
import { useStudio, useStudioActions } from '../../store'
import {
  getThemeChoice,
  setStoredThemeChoice,
  subscribeTheme,
  type ThemeChoice,
} from '../../theme'
import { PrefRow, PrefSection, PrefSwitch, usePersistentBoolean } from '../ui'
import {
  SETTINGS_BENCH_WIDTH_AUTO,
  SETTINGS_BENCH_WIDTH_MAX,
  SETTINGS_BENCH_WIDTH_MIN,
  SETTINGS_NAV_WIDTH_AUTO,
  SETTINGS_NAV_WIDTH_MAX,
  SETTINGS_NAV_WIDTH_MIN,
  filterSettingsShortcuts,
  formatSettingsWidth,
  isDefaultLookSettings,
  isMacShortcutPlatform,
  localizeShortcutKey,
  settingsWidthSliderValue,
  type ShortcutEntry,
} from './settingsUx'

const REDUCED_MOTION_KEY = 'matrix.studio.reducedMotion'

const THEMES: Array<{ value: ThemeChoice; label: string }> = [
  { value: 'light', label: '白色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
]

const FONT_SCALE_OPTIONS: Array<{ value: StudioFontScale; label: string }> = [
  { value: 'compact', label: '小' },
  { value: 'standard', label: '标准' },
  { value: 'large', label: '大' },
]

const FONT_SCALE_META: Record<StudioFontScale, { label: string; size: number }> = {
  compact: { label: '小', size: 13 },
  standard: { label: '标准', size: 14 },
  large: { label: '大', size: 15 },
}

function chooseTheme(next: ThemeChoice) {
  setStoredThemeChoice(next)
}

function ThemePreview({ skin }: { skin: 'light' | 'dark' }) {
  return (
    <span className={`mini-window ${skin}-sample`}>
      <span className="mini-nav"><i /><i /><i /></span>
      <span className="mini-chat"><i /><i /><i /><i /></span>
      <span className="mini-tools" />
    </span>
  )
}

function TypographyPreview({ scale }: { scale: StudioFontScale }) {
  const meta = FONT_SCALE_META[scale]
  return (
    <div
      className="pp-typography-preview"
      data-font={scale}
      role="group"
      aria-label={`字号预览：${meta.label}（${meta.size}px）`}
    >
      <div className="pp-typography-preview__bar">
        <span className="pp-typography-preview__title">字号预览</span>
        <span className="pp-typography-preview__meta">{meta.label} · {meta.size}px</span>
      </div>
      <div className="pp-typography-preview__msg pp-typography-preview__msg--user">
        <span className="pp-typography-preview__role">你</span>
        <p>把说明文字调大一点，长会话读起来会更轻松。</p>
      </div>
      <div className="pp-typography-preview__msg pp-typography-preview__msg--assistant">
        <span className="pp-typography-preview__role">助手</span>
        <p>消息、说明文字与输入区会保持同一阅读字号，代码块按等宽字体同步缩放。</p>
      </div>
      <pre className="pp-typography-preview__code"><code>npm run typecheck -- --pretty</code></pre>
    </div>
  )
}

export function LookSettings() {
  const actions = useStudioActions()
  const theme = useStudio((s) => s.theme)
  const fontScale = useStudio((s) => s.fontScale)
  const choice = useSyncExternalStore(subscribeTheme, getThemeChoice, getThemeChoice)
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches,
  )
  const [systemReduced, setSystemReduced] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  const [reduced, setReduced] = usePersistentBoolean(REDUCED_MOTION_KEY, false)
  const lookIsDefault = isDefaultLookSettings({
    themeChoice: choice,
    fontScale,
    reducedMotion: reduced,
  })

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const update = () => setSystemDark(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setSystemReduced(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    const root = document.documentElement
    const active = reduced || systemReduced
    if (active) root.setAttribute('data-reduce-motion', '')
    else root.removeAttribute('data-reduce-motion')
    root.dataset.motion = active ? 'reduced' : 'full'
  }, [reduced, systemReduced])

  const restoreLookDefaults = () => {
    chooseTheme('system')
    actions.setFontScale('standard')
    setReduced(false)
  }

  return (
    <>
      <div className="settings-look-toolbar">
        <p className="page-muted">外观设置立即生效，并仅保存在本机。</p>
        <button
          type="button"
          className="btn"
          disabled={lookIsDefault}
          onClick={restoreLookDefaults}
        >
          <RotateCcw size={14} aria-hidden="true" />
          恢复外观默认值
        </button>
      </div>

      <section>
        <h3>主题</h3>
        <div className="theme-cards" role="group" aria-label="主题">
          {THEMES.map((item) => {
            const selected = choice === item.value
            return (
              <button
                type="button"
                key={item.value}
                className="theme-card"
                aria-pressed={selected}
                onClick={() => chooseTheme(item.value)}
              >
                <span className="mini-display" aria-hidden="true">
                  {item.value === 'system' ? (
                    <>
                      <ThemePreview skin="light" />
                      <ThemePreview skin="dark" />
                    </>
                  ) : (
                    <ThemePreview skin={item.value} />
                  )}
                </span>
                <span className="row">
                  {item.label}
                  <span>{selected ? <Check size={12} /> : null}</span>
                </span>
              </button>
            )
          })}
        </div>
        <p className="page-muted" style={{ marginTop: 10 }}>
          当前生效：{theme === 'dark' ? '深色' : '白色'}
          {choice === 'system' ? `（跟随系统，系统当前为${systemDark ? '深色' : '白色'}）` : ''}
        </p>
      </section>

      <PrefSection title="阅读与交互">
        <PrefRow label="对话字号" description="调整消息和输入区的文字大小">
          <div className="pref-options" role="group" aria-label="对话字号">
            {FONT_SCALE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={fontScale === option.value}
                onClick={() => actions.setFontScale(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </PrefRow>
        <PrefRow
          label="减少动态效果"
          description={
            systemReduced
              ? '系统已开启减少动态效果'
              : '减少界面过渡和协作图动画'
          }
        >
          <PrefSwitch
            checked={reduced || systemReduced}
            disabled={systemReduced}
            label="减少动态效果"
            title={systemReduced ? '由系统偏好接管' : '减少界面过渡和协作图动画'}
            onChange={setReduced}
          />
        </PrefRow>
        <div className="pref-row pp-typography-row">
          <div className="stack flex">
            <b>实时预览</b>
            <small>示例文字会随当前对话字号同步缩放</small>
          </div>
          <TypographyPreview scale={fontScale} />
        </div>
      </PrefSection>
    </>
  )
}

export function LayoutSettings() {
  const actions = useStudioActions()
  const navOpen = useStudio((s) => s.navOpen)
  const benchOpen = useStudio((s) => s.benchOpen)
  const navWidth = useStudio((s) => s.navWidth)
  const benchWidth = useStudio((s) => s.benchWidth)
  const benchTab = useStudio((s) => s.benchTab)
  const layoutIsDefault = navOpen && !benchOpen && navWidth === 0 && benchWidth === 0
  const navSliderValue = settingsWidthSliderValue(
    navWidth,
    SETTINGS_NAV_WIDTH_MIN,
    SETTINGS_NAV_WIDTH_MAX,
    SETTINGS_NAV_WIDTH_AUTO,
  )
  const benchSliderValue = settingsWidthSliderValue(
    benchWidth,
    SETTINGS_BENCH_WIDTH_MIN,
    SETTINGS_BENCH_WIDTH_MAX,
    SETTINGS_BENCH_WIDTH_AUTO,
  )

  const restoreLayoutDefaults = () => {
    actions.toggleNav(true)
    actions.toggleBench(false)
    actions.setNavWidth(0)
    actions.setBenchWidth(0)
  }

  return (
    <>
      <div className="settings-look-toolbar">
        <p className="page-muted">布局设置立即生效；自动宽度会随窗口大小调整。</p>
        <button
          type="button"
          className="btn"
          disabled={layoutIsDefault}
          onClick={restoreLayoutDefaults}
        >
          <RotateCcw size={14} aria-hidden="true" />
          恢复默认布局
        </button>
      </div>

      <PrefSection title="桌面布局">
        <PrefRow label="展开左侧栏" description="显示项目、最近会话和成员">
          <PrefSwitch
            checked={navOpen}
            label="展开左侧栏"
            onChange={(next) => actions.toggleNav(next)}
          />
        </PrefRow>
        <PrefRow label="展开右侧栏" description="显示右侧工作台，面板页签随视图记忆">
          <PrefSwitch
            checked={benchOpen}
            label="展开右侧栏"
            onChange={(next) => actions.toggleBench(next)}
          />
        </PrefRow>
        <PrefRow
          label="侧栏宽度"
          description={`拖动滑块调整宽度；当前 左侧 ${navWidth > 0 ? `${navWidth}px` : '自动'} · 右侧 ${benchWidth > 0 ? `${benchWidth}px` : '自动'}`}
        >
          <div className="settings-range-stack">
            <div className="settings-range-row">
              <span className="settings-range-label">左侧导航</span>
              <output className="settings-range-value" htmlFor="settings-nav-width">
                {formatSettingsWidth(navWidth)}
              </output>
              <input
                id="settings-nav-width"
                className="settings-range"
                type="range"
                min={SETTINGS_NAV_WIDTH_MIN}
                max={SETTINGS_NAV_WIDTH_MAX}
                step={4}
                value={navSliderValue}
                aria-label="左侧导航宽度"
                aria-valuetext={
                  navWidth > 0
                    ? `${navWidth} 像素`
                    : `自动（约 ${navSliderValue} 像素）`
                }
                title={
                  navOpen
                    ? `${SETTINGS_NAV_WIDTH_MIN}–${SETTINGS_NAV_WIDTH_MAX}px`
                    : '左侧栏已收起，展开后按此宽度显示'
                }
                onChange={(event) => actions.setNavWidth(Number(event.target.value))}
              />
              <button
                type="button"
                className="btn settings-range-auto"
                disabled={navWidth === 0}
                aria-label="左侧导航宽度设为自动"
                title="恢复自动宽度"
                onClick={() => actions.setNavWidth(0)}
              >
                自动
              </button>
            </div>
            <div className="settings-range-row">
              <span className="settings-range-label">右侧工作台</span>
              <output className="settings-range-value" htmlFor="settings-bench-width">
                {formatSettingsWidth(benchWidth)}
              </output>
              <input
                id="settings-bench-width"
                className="settings-range"
                type="range"
                min={SETTINGS_BENCH_WIDTH_MIN}
                max={SETTINGS_BENCH_WIDTH_MAX}
                step={10}
                value={benchSliderValue}
                aria-label="右侧工作台宽度"
                aria-valuetext={
                  benchWidth > 0
                    ? `${benchWidth} 像素`
                    : `自动（约 ${benchSliderValue} 像素）`
                }
                title={
                  benchOpen
                    ? `${SETTINGS_BENCH_WIDTH_MIN}–${SETTINGS_BENCH_WIDTH_MAX}px`
                    : '右侧栏已收起，展开后按此宽度显示'
                }
                onChange={(event) => actions.setBenchWidth(Number(event.target.value))}
              />
              <button
                type="button"
                className="btn settings-range-auto"
                disabled={benchWidth === 0}
                aria-label="右侧工作台宽度设为自动"
                title="恢复自动宽度"
                onClick={() => actions.setBenchWidth(0)}
              >
                自动
              </button>
            </div>
            {!navOpen || !benchOpen ? (
              <p className="settings-range-hint">
                {!navOpen ? '左侧栏已收起' : ''}
                {!navOpen && !benchOpen ? '，' : ''}
                {!benchOpen ? '右侧栏已收起' : ''}
                ；宽度会在展开后生效。
              </p>
            ) : null}
          </div>
        </PrefRow>
      </PrefSection>

      <PrefSection title="紧凑窗口">
        <PrefRow
          label="抽屉模式"
          description="窄窗口下，点击边栏图标临时展开，按 Esc 收起"
        >
          <small>自动</small>
        </PrefRow>
        <PrefRow label="当前工作台页签" description="在工作台切换后自动记忆">
          <small>{benchTabLabel(benchTab)}</small>
        </PrefRow>
      </PrefSection>
    </>
  )
}

function benchTabLabel(tab: string): string {
  const labels: Record<string, string> = {
    details: '详情',
    file: '文件',
    diff: 'Diff',
    trace: '执行轨迹',
    checks: '检查',
    terminal: '终端',
    browser: '浏览器',
    git: 'Git',
    editor: '编辑器',
    ssh: 'SSH',
  }
  return labels[tab] ?? tab
}

const WINDOW_KEYS: ShortcutEntry[] = [
  { name: '快速切换', keys: ['Ctrl', 'K'] },
  { name: '新建会话', keys: ['Ctrl', 'N'] },
  { name: '待处理', keys: ['Ctrl', 'I'] },
  { name: '设置', keys: ['Ctrl', ','] },
  { name: '左侧栏', keys: ['Ctrl', 'B'] },
  { name: '右侧栏', keys: ['Ctrl', 'Alt', 'B'] },
  { name: '终端 / SSH', keys: ['Ctrl', '`'] },
]

const CHAT_KEYS: ShortcutEntry[] = [
  { name: '使用命令', keys: ['/'] },
  { name: '选择对象', keys: ['/model', '/agent', '/bot', '/team'] },
  { name: '关联项目', keys: ['/project'] },
  { name: '引用上下文', keys: ['@'] },
  { name: '发送', keys: ['Enter'] },
  { name: '换行', keys: ['Shift', 'Enter'] },
  { name: '插话到当前任务（活动工程任务）', keys: ['Ctrl', 'Enter'] },
  { name: '会话内搜索', keys: ['Ctrl', 'F'] },
  { name: '上一条 / 下一条我的消息', keys: ['Alt', '↑ / ↓'] },
  { name: '打开快捷键帮助', keys: ['?'] },
  { name: '关闭搜索、建议菜单或弹层', keys: ['Esc'] },
]

export function KeysSettings() {
  const isMac =
    typeof navigator !== 'undefined' &&
    isMacShortcutPlatform(navigator.platform, navigator.userAgent)
  const [filter, setFilter] = useState('')
  const filterRef = useRef<HTMLInputElement>(null)
  const windowKeys = filterSettingsShortcuts(WINDOW_KEYS, filter, isMac)
  const chatKeys = filterSettingsShortcuts(CHAT_KEYS, filter, isMac)
  const total = windowKeys.length + chatKeys.length
  const hasFilter = filter.trim().length > 0
  const totalShortcuts = WINDOW_KEYS.length + CHAT_KEYS.length

  const clearFilter = () => {
    setFilter('')
    if (filterRef.current && filterRef.current.getClientRects().length > 0) {
      filterRef.current.focus({ preventScroll: true })
    }
  }

  const rows = (list: ShortcutEntry[]) =>
    list.map((item) => (
      <PrefRow key={item.name} label={item.name}>
        <span className="row settings-shortcut-keys">
          {item.keys.map((key, index) => (
            <kbd key={`${item.name}-${key}-${index}`}>{localizeShortcutKey(key, isMac)}</kbd>
          ))}
        </span>
      </PrefRow>
    ))

  return (
    <>
      <div className="settings-keys-toolbar">
        <p className="page-muted settings-keys-note">
          快捷键随平台显示 Ctrl/⌘/⌥；可在会话中按 ? 打开。
        </p>
        <div className="pref-search settings-shortcut-filter">
          <Search size={15} aria-hidden="true" />
          <input
            ref={filterRef}
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="筛选快捷键或按键"
            aria-label="筛选快捷键"
            autoComplete="off"
            spellCheck={false}
          />
          {filter ? (
            <button
              type="button"
              className="pref-search-clear"
              aria-label="清除快捷键筛选"
              title="清除筛选"
              onClick={clearFilter}
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <small className="settings-shortcut-count" aria-live="polite" role="status">
          {hasFilter
            ? total > 0
              ? `${total} 项快捷键`
              : '无匹配'
            : `共 ${totalShortcuts} 项`}
        </small>
      </div>

      {total === 0 ? (
        <div className="page-empty settings-shortcut-empty">
          <Search size={22} aria-hidden="true" />
          <b>没有匹配的快捷键</b>
          <span>试试搜索“搜索”“发送”或“Ctrl”。</span>
          <button type="button" className="btn" onClick={clearFilter}>
            清除筛选
          </button>
        </div>
      ) : (
        <>
          {windowKeys.length > 0 ? (
            <PrefSection title="窗口">{rows(windowKeys)}</PrefSection>
          ) : null}
          {chatKeys.length > 0 ? (
            <PrefSection title="会话">{rows(chatKeys)}</PrefSection>
          ) : null}
        </>
      )}
    </>
  )
}
