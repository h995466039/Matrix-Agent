import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react'
import {
  ImagePlus,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import type { StudioFontScale } from '../../types'
import { useStudio, useStudioActions } from '../../store'
import { macShortcuts, ShortcutKeys, useShortcutGroups } from '../../shortcuts'
import {
  getThemeChoice,
  setStoredThemeChoice,
  subscribeTheme,
  type ThemeChoice,
} from '../../theme'
import {
  DEFAULT_WALLPAPER_OPACITY,
  WALLPAPER_MAX_OPACITY,
  WALLPAPER_MIN_OPACITY,
  clearWallpaper,
  getWallpaperSnapshot,
  prepareWallpaperFile,
  resetWallpaperToDefaults,
  setWallpaperImage,
  setWallpaperOpacity,
  subscribeWallpaper,
  type WallpaperState,
} from '../../wallpaper'
import { PrefRow, PrefSection, PrefSwitch, usePersistentBoolean } from '../ui'
import {
  SETTINGS_BENCH_WIDTH_AUTO,
  SETTINGS_BENCH_WIDTH_MAX,
  SETTINGS_BENCH_WIDTH_MIN,
  SETTINGS_NAV_WIDTH_AUTO,
  SETTINGS_NAV_WIDTH_MAX,
  SETTINGS_NAV_WIDTH_MIN,
  filterSettingsShortcuts,
  computeStudioLayout,
  isDefaultLookSettings,
  settingsWidthSliderValue,
} from './settingsUx'

const REDUCED_MOTION_KEY = 'matrix.studio.reducedMotion'

const THEMES: Array<{ value: ThemeChoice; label: string }> = [
  { value: 'light', label: '浅色' },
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
  large: { label: '大', size: 16 },
}

function chooseTheme(next: ThemeChoice) {
  setStoredThemeChoice(next)
}

function useViewportWidth(): number {
  const [width, setWidth] = useState(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth,
  )
  useEffect(() => {
    let frame = 0
    const update = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        setWidth(window.innerWidth)
      })
    }
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('resize', update)
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [])
  return width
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
      <div className="pp-typography-preview__header">对话预览 · {meta.size}px</div>
      <div className="pp-typography-preview__msg pp-typography-preview__msg--user">
        <p>把说明文字调大一点，长会话读起来会更轻松。</p>
      </div>
      <div className="pp-typography-preview__msg pp-typography-preview__msg--assistant">
        <p>消息、说明文字与输入区会保持同一阅读字号，代码块按等宽字体同步缩放。</p>
      </div>
      <pre className="pp-typography-preview__code"><code>npm run typecheck -- --pretty</code></pre>
    </div>
  )
}

interface WallpaperFeedback {
  tone: 'info' | 'ok' | 'error'
  message: string
}

function WallpaperSettings({ wallpaper }: { wallpaper: WallpaperState }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [feedback, setFeedback] = useState<WallpaperFeedback | null>(null)

  const applyFile = async (file: File | undefined) => {
    if (!file || busy) return
    setBusy(true)
    setFeedback({ tone: 'info', message: '正在本地处理图片并生成壁纸预览…' })
    try {
      const imageUrl = await prepareWallpaperFile(file)
      const result = setWallpaperImage(imageUrl)
      if (!result.ok) throw new Error(result.error || '壁纸保存失败。')
      setFeedback({ tone: 'ok', message: '壁纸已应用并保存在本机。' })
    } catch (error) {
      setFeedback({
        tone: 'error',
        message: error instanceof Error ? error.message : '无法处理这张图片。',
      })
    } finally {
      setBusy(false)
    }
  }

  const chooseFile = () => {
    if (!busy) inputRef.current?.click()
  }

  const changeOpacity = (next: number) => {
    const result = setWallpaperOpacity(next)
    if (result.ok) {
      setFeedback(null)
      return
    }
    setFeedback({ tone: 'error', message: result.error || '透明度保存失败。' })
  }

  const removeWallpaper = () => {
    const result = clearWallpaper()
    if (result.ok) {
      setFeedback({ tone: 'ok', message: '已清除全局壁纸。' })
      return
    }
    setFeedback({ tone: 'error', message: result.error || '清除壁纸失败。' })
  }

  const resetOpacity = () => {
    const result = setWallpaperOpacity(DEFAULT_WALLPAPER_OPACITY)
    if (result.ok) {
      setFeedback({ tone: 'ok', message: '壁纸强度已恢复为 55%。' })
      return
    }
    setFeedback({ tone: 'error', message: result.error || '透明度保存失败。' })
  }

  return (
    <PrefSection title="全局壁纸">
      <div className="pp-wallpaper">
        <input
          ref={inputRef}
          className="pp-wallpaper__file"
          type="file"
          tabIndex={-1}
          accept="image/png,image/jpeg,image/webp,image/avif"
          aria-label="选择本地壁纸图片"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            void applyFile(file)
          }}
        />
        <button
          type="button"
          className="pp-wallpaper__preview"
          data-empty={!wallpaper.imageUrl}
          data-dragging={dragging || undefined}
          aria-label={wallpaper.imageUrl ? '更换全局壁纸' : '选择全局壁纸'}
          onClick={chooseFile}
          onDragEnter={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragOver={(event) => {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
            setDragging(true)
          }}
          onDragLeave={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
            setDragging(false)
          }}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            void applyFile(event.dataTransfer.files[0])
          }}
        >
          {wallpaper.imageUrl ? (
            <img
              src={wallpaper.imageUrl}
              alt=""
              style={{ opacity: wallpaper.opacity / 100 }}
              draggable={false}
            />
          ) : (
            <span className="pp-wallpaper__empty">
              <ImagePlus size={22} aria-hidden="true" />
              <b>添加一张全局壁纸</b>
              <small>点击选择，或把图片拖到这里</small>
            </span>
          )}
          <span className="pp-wallpaper__strength" aria-hidden="true">
            {wallpaper.imageUrl ? `${wallpaper.opacity}%` : '未设置'}
          </span>
          {dragging ? <span className="pp-wallpaper__drop-hint">松开以应用壁纸</span> : null}
        </button>

        <div className="pp-wallpaper__controls">
          <div className="pp-wallpaper__intro">
            <b>全局透明壁纸</b>
            <small>图片只在本机处理，覆盖会话、工作台、设置页与弹层。</small>
          </div>
          <div className="pp-wallpaper__actions">
            <button type="button" className="btn primary" disabled={busy} onClick={chooseFile}>
              <Upload size={14} aria-hidden="true" />
              {busy ? '正在处理…' : wallpaper.imageUrl ? '更换图片' : '选择图片'}
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy || !wallpaper.imageUrl}
              onClick={removeWallpaper}
            >
              <Trash2 size={14} aria-hidden="true" />
              清除
            </button>
          </div>
          <small className="pp-wallpaper__formats">PNG、JPEG、WebP、AVIF · 最大 20 MB</small>
        </div>
      </div>

      <div className="pp-wallpaper__opacity">
        <div className="between">
          <label htmlFor="wallpaper-opacity">
            <b>壁纸透明度</b>
            <small>0% 完全隐藏 · 100% 最明显</small>
          </label>
          <output htmlFor="wallpaper-opacity">{wallpaper.opacity}%</output>
        </div>
        <div className="pp-wallpaper__slider">
          <input
            id="wallpaper-opacity"
            type="range"
            min={WALLPAPER_MIN_OPACITY}
            max={WALLPAPER_MAX_OPACITY}
            step={1}
            value={wallpaper.opacity}
            aria-valuetext={`${wallpaper.opacity}%`}
            style={{ '--wallpaper-progress': `${wallpaper.opacity}%` } as CSSProperties}
            onChange={(event) => changeOpacity(Number(event.currentTarget.value))}
          />
          <button
            type="button"
            className="icon"
            title={`恢复 ${DEFAULT_WALLPAPER_OPACITY}%`}
            aria-label={`恢复默认壁纸透明度 ${DEFAULT_WALLPAPER_OPACITY}%`}
            disabled={wallpaper.opacity === DEFAULT_WALLPAPER_OPACITY}
            onClick={resetOpacity}
          >
            <RotateCcw size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      {feedback ? (
        <p
          className="pp-wallpaper__feedback"
          data-tone={feedback.tone}
          role={feedback.tone === 'error' ? 'alert' : 'status'}
        >
          {feedback.message}
        </p>
      ) : null}
    </PrefSection>
  )
}

export function LookSettings() {
  const actions = useStudioActions()
  const theme = useStudio((s) => s.theme)
  const fontScale = useStudio((s) => s.fontScale)
  const themeButtonRefs = useRef<Record<ThemeChoice, HTMLButtonElement | null>>({
    light: null,
    dark: null,
    system: null,
  })
  const choice = useSyncExternalStore(subscribeTheme, getThemeChoice, getThemeChoice)
  const wallpaper = useSyncExternalStore(
    subscribeWallpaper,
    getWallpaperSnapshot,
    getWallpaperSnapshot,
  )
  const [systemReduced, setSystemReduced] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  const [reduced, setReduced] = usePersistentBoolean(REDUCED_MOTION_KEY, false)
  const lookIsDefault = isDefaultLookSettings({
    themeChoice: choice,
    fontScale,
    reducedMotion: reduced,
    wallpaperEnabled: Boolean(wallpaper.imageUrl),
    wallpaperOpacity: wallpaper.opacity,
  })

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
    chooseTheme('light')
    actions.setFontScale('standard')
    setReduced(false)
    resetWallpaperToDefaults()
    window.requestAnimationFrame(() => {
      themeButtonRefs.current.light?.focus({ preventScroll: true })
    })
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

      <PrefSection title="界面">
        <PrefRow
          label="主题"
          description={
            choice === 'system'
              ? `跟随系统 · 当前为${theme === 'dark' ? '深色' : '浅色'}`
              : '选择浅色、深色或跟随系统，立即生效并保存在本机'
          }
        >
          <div className="pref-options" role="group" aria-label="主题">
            {THEMES.map((item) => {
              const selected = choice === item.value
              return (
                <button
                  ref={(node) => {
                    themeButtonRefs.current[item.value] = node
                  }}
                  type="button"
                  key={item.value}
                  aria-pressed={selected}
                  onClick={() => chooseTheme(item.value)}
                >
                  {item.label}
                </button>
              )
            })}
          </div>
        </PrefRow>
        <PrefRow label="对话字号" description="调整消息、活动和输入框的文字大小 · 默认 14 px">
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
        <TypographyPreview scale={fontScale} />
      </PrefSection>
      <WallpaperSettings wallpaper={wallpaper} />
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
  const viewportWidth = useViewportWidth()
  const navSwitchRef = useRef<HTMLButtonElement>(null)
  const navRangeRef = useRef<HTMLInputElement>(null)
  const benchRangeRef = useRef<HTMLInputElement>(null)
  const layout = computeStudioLayout({
    viewportWidth,
    navOpen,
    benchOpen,
    narrow: viewportWidth <= 830,
    compact: viewportWidth <= 1023,
    benchExpanded: false,
    navWidth,
    benchWidth,
  })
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
  const navExpected = navWidth > 0 ? Math.round(navWidth) : layout.navPreferred
  const benchExpected = benchWidth > 0 ? Math.round(benchWidth) : layout.benchPreferred
  const navValueText =
    navWidth > 0
      ? `期望 ${navExpected}px，当前 ${layout.effNav}px`
      : `自动，当前 ${layout.effNav}px`
  const benchValueText =
    benchWidth > 0
      ? `期望 ${benchExpected}px，当前 ${layout.effBench}px`
      : `自动，当前 ${layout.effBench}px`

  const restoreLayoutDefaults = () => {
    actions.toggleNav(true)
    actions.toggleBench(false)
    actions.setNavWidth(0)
    actions.setBenchWidth(0)
    window.requestAnimationFrame(() => {
      navSwitchRef.current?.focus({ preventScroll: true })
    })
  }

  const resetNavWidth = () => {
    actions.setNavWidth(0)
    window.requestAnimationFrame(() => {
      navRangeRef.current?.focus({ preventScroll: true })
    })
  }

  const resetBenchWidth = () => {
    actions.setBenchWidth(0)
    window.requestAnimationFrame(() => {
      benchRangeRef.current?.focus({ preventScroll: true })
    })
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
        <PrefRow
          label="展开左侧栏"
          description={
            navOpen
              ? '显示项目、最近会话和成员'
              : '当前已收起；展开后显示项目、最近会话和成员'
          }
        >
          <PrefSwitch
            ref={navSwitchRef}
            checked={navOpen}
            label="展开左侧栏"
            onChange={(next) => actions.toggleNav(next)}
          />
        </PrefRow>
        <PrefRow
          label="展开右侧栏"
          description={
            benchOpen
              ? '显示右侧工作台，面板页签随视图记忆'
              : '当前已收起；展开后显示右侧工作台'
          }
        >
          <PrefSwitch
            checked={benchOpen}
            label="展开右侧栏"
            onChange={(next) => actions.toggleBench(next)}
          />
        </PrefRow>
        <PrefRow
          label="侧栏宽度"
          description="期望宽度会保存；实际宽度受窗口与对话最小宽度约束"
        >
          <div className="settings-range-stack">
            <div className="settings-range-row">
              <span className="settings-range-label">左侧导航</span>
              <output
                className="settings-range-value"
                htmlFor="settings-nav-width"
                data-nav-current={layout.effNav}
              >
                {navValueText}
              </output>
              <input
                id="settings-nav-width"
                ref={navRangeRef}
                className="settings-range"
                type="range"
                min={SETTINGS_NAV_WIDTH_MIN}
                max={SETTINGS_NAV_WIDTH_MAX}
                step={4}
                value={navSliderValue}
                aria-label="左侧导航宽度"
                aria-valuetext={`${navValueText}，最大可用 ${Math.floor(layout.navMax)} 像素`}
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
                onClick={resetNavWidth}
              >
                自动
              </button>
            </div>
            <small className="settings-range-limit">
              最大可用 {Math.floor(layout.navMax)}px
              {layout.navConstrained ? ' · 已为对话保留空间' : ''}
            </small>
            <div className="settings-range-row">
              <span className="settings-range-label">右侧工作台</span>
              <output
                className="settings-range-value"
                htmlFor="settings-bench-width"
                data-bench-current={layout.effBench}
              >
                {benchValueText}
              </output>
              <input
                id="settings-bench-width"
                ref={benchRangeRef}
                className="settings-range"
                type="range"
                min={SETTINGS_BENCH_WIDTH_MIN}
                max={SETTINGS_BENCH_WIDTH_MAX}
                step={10}
                value={benchSliderValue}
                aria-label="右侧工作台宽度"
                aria-valuetext={`${benchValueText}，最大可用 ${Math.floor(layout.benchMax)} 像素`}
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
                onClick={resetBenchWidth}
              >
                自动
              </button>
            </div>
            <small className="settings-range-limit">
              最大可用 {Math.floor(layout.benchMax)}px
              {layout.benchConstrained ? ' · 已为对话保留空间' : ''}
            </small>
            <div
              className="settings-layout-preview"
              data-layout-preview
              role="status"
              aria-live="polite"
            >
              <span>
                左侧{' '}
                <b data-nav-current={layout.effNav}>
                  {layout.navDocked ? `${layout.effNav}px` : navOpen ? '抽屉' : '收起'}
                </b>
              </span>
              <span>
                对话 <b>{layout.deskWidth}px</b>
              </span>
              <span>
                右侧{' '}
                <b data-bench-current={layout.effBench}>
                  {layout.benchDocked ? `${layout.effBench}px` : benchOpen ? '抽屉' : '收起'}
                </b>
              </span>
              <small>
                窗口 {viewportWidth}px · 左右栏收起时保留侧栏轨道
              </small>
            </div>
          </div>
        </PrefRow>
      </PrefSection>

      <PrefSection title="右侧工作台">
        <PrefRow label="当前工作台页签" description="在工作台切换后自动记忆">
          <small>{benchTabLabel(benchTab)}</small>
        </PrefRow>
      </PrefSection>

      <PrefSection title="紧凑窗口">
        <div className="settings-compact-help">
          <p>
            <b>窗口宽度小于 1023px</b>
            <span>右侧工作台自动切换为抽屉，临时覆盖对话区。</span>
          </p>
          <p>
            <b>窗口宽度小于 830px</b>
            <span>左侧导航自动切换为抽屉；按 Esc 收起当前抽屉。</span>
          </p>
        </div>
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

export function KeysSettings({
  filter: controlledFilter,
  onFilterChange,
  target,
}: {
  filter?: string
  onFilterChange?: (next: string) => void
  target?: { query: string; detail?: string; nonce: number } | null
} = {}) {
  const groups = useShortcutGroups(true)
  const [localFilter, setLocalFilter] = useState('')
  const filter = controlledFilter ?? localFilter
  const setFilter = (next: string) => {
    if (controlledFilter === undefined) setLocalFilter(next)
    onFilterChange?.(next)
  }
  const filterRef = useRef<HTMLInputElement>(null)
  const targetRowRef = useRef<HTMLDivElement>(null)
  const matches = groups.map(({ title, items }) => ({
    title,
    items: filterSettingsShortcuts(items, filter, macShortcuts),
  })).filter(({ items }) => items.length > 0)
  const total = matches.reduce((sum, group) => sum + group.items.length, 0)
  const hasFilter = filter.trim().length > 0
  const targetItem = target?.query
    ? groups
        .flatMap((group) => group.items)
        .find((item) => filterSettingsShortcuts([item], target.query, macShortcuts).length > 0) ?? null
    : null
  const highlightedName = targetItem?.name ?? null

  useEffect(() => {
    if (!target || !targetItem) return
    const frame = window.requestAnimationFrame(() => {
      const row = targetRowRef.current
      if (!row) return
      const reduceMotion =
        document.documentElement.hasAttribute('data-reduce-motion') ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      row.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' })
      row.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [target?.nonce, targetItem])

  useEffect(() => {
    const search = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f') return
      const field = filterRef.current
      if (!field || field.closest('[inert]') || document.querySelectorAll('dialog[open]').length > 1) return
      event.preventDefault()
      field.focus()
      field.select()
    }
    window.addEventListener('keydown', search, true)
    return () => window.removeEventListener('keydown', search, true)
  }, [])

  const clearFilter = () => {
    setFilter('')
    if (filterRef.current && filterRef.current.getClientRects().length > 0) {
      filterRef.current.focus({ preventScroll: true })
    }
  }

  return (
    <>
      <div className="settings-keys-toolbar">
        <p className="page-muted settings-keys-note">
          在会话中按 <kbd>?</kbd> 查看常用快捷键。
        </p>
        <div className="pref-search settings-shortcut-filter">
          <Search size={15} aria-hidden="true" />
          <input
            ref={filterRef}
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing || !filter) return
              event.preventDefault()
              event.stopPropagation()
              clearFilter()
            }}
            placeholder="筛选操作或按键"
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
          ) : <kbd>{macShortcuts ? '⌘ F' : 'Ctrl F'}</kbd>}
        </div>
        <small className="settings-shortcut-count" aria-live="polite" role="status">
          {hasFilter
            ? total > 0
              ? `${total} 项快捷键`
              : '无匹配'
            : `共 ${total} 项`}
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
        matches.map(({ title, items }) => (
          <PrefSection key={title} title={title}>
            {items.map((item) => {
              const targeted = highlightedName === item.name
              return (
                <div
                  ref={targeted ? targetRowRef : undefined}
                  className={`pref-row settings-shortcut-row${targeted ? ' is-search-target' : ''}`}
                  data-shortcut-row={item.name}
                  data-shortcut-target={targeted ? 'true' : undefined}
                  tabIndex={-1}
                  key={item.name}
                >
                  <span>{item.name}</span>
                  <span className="row settings-shortcut-keys"><ShortcutKeys keys={item.keys} /></span>
                  {item.hint ? <small>{item.hint}</small> : null}
                </div>
              )
            })}
          </PrefSection>
        ))
      )}
    </>
  )
}
