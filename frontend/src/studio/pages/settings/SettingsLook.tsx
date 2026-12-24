import { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import type { StudioFontScale } from '../../types'
import { useStudio, useStudioActions } from '../../store'
import { PrefRow, PrefSection, PrefSwitch, usePersistentBoolean } from '../ui'

type ThemeChoice = 'light' | 'dark' | 'system'

const THEME_CHOICE_KEY = 'matrix.studio.themeChoice'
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

function readThemeChoice(): ThemeChoice | null {
  try {
    const raw = window.localStorage.getItem(THEME_CHOICE_KEY)
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw
  } catch {
    // storage unavailable
  }
  return null
}

function writeThemeChoice(choice: ThemeChoice): void {
  try {
    window.localStorage.setItem(THEME_CHOICE_KEY, choice)
  } catch {
    // storage unavailable
  }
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

export function LookSettings() {
  const actions = useStudioActions()
  const theme = useStudio((s) => s.theme)
  const fontScale = useStudio((s) => s.fontScale)
  const [choice, setChoice] = useState<ThemeChoice>(() => readThemeChoice() ?? theme)
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches,
  )
  const [systemReduced, setSystemReduced] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  const [reduced, setReduced] = usePersistentBoolean(REDUCED_MOTION_KEY, false)

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const update = () => setSystemDark(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    if (choice !== 'system') return
    actions.setTheme(systemDark ? 'dark' : 'light')
  }, [choice, systemDark, actions])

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

  const chooseTheme = (next: ThemeChoice) => {
    setChoice(next)
    writeThemeChoice(next)
    if (next !== 'system') actions.setTheme(next)
  }

  return (
    <>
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
  const defaults = navWidth === 0 && benchWidth === 0

  return (
    <>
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
          description={`拖动分隔线调整宽度；当前 左侧 ${navWidth > 0 ? `${navWidth}px` : '自动'} · 右侧 ${benchWidth > 0 ? `${benchWidth}px` : '自动'}`}
        >
          <button
            type="button"
            className="btn"
            disabled={defaults}
            onClick={() => {
              actions.setNavWidth(0)
              actions.setBenchWidth(0)
            }}
          >
            还原默认宽度
          </button>
        </PrefRow>
      </PrefSection>

      <PrefSection title="紧凑窗口">
        <PrefRow
          label="抽屉模式"
          description="窄窗口下，点击边栏图标临时展开，按 Esc 收起"
        >
          <small>自动</small>
        </PrefRow>
        <PrefRow label="工作台默认页签" description="右侧工作台当前选中的面板">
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
  }
  return labels[tab] ?? tab
}

const WINDOW_KEYS: Array<[string, string]> = [
  ['快速切换', 'Ctrl K'],
  ['新建会话', 'Ctrl N'],
  ['待处理', 'Ctrl I'],
  ['设置', 'Ctrl ,'],
  ['左侧栏', 'Ctrl B'],
  ['右侧栏', 'Ctrl Alt B'],
  ['终端 / SSH', 'Ctrl 反引号'],
]

const CHAT_KEYS: Array<[string, string]> = [
  ['使用命令', '/'],
  ['选择对象', '/model /agent /bot /team'],
  ['关联项目', '/project'],
  ['引用上下文', '@'],
  ['发送', 'Enter'],
  ['换行', 'Shift Enter'],
  ['立即插话 · Pi', 'Ctrl Enter'],
]

export function KeysSettings() {
  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(`${navigator.platform} ${navigator.userAgent}`)
  const localize = (key: string) =>
    isMac ? key.replace('Ctrl', '⌘').replace('Alt', '⌥') : key

  const rows = (list: Array<[string, string]>) =>
    list.map(([name, keys]) => (
      <PrefRow key={name} label={name}>
        <span className="row">
          {keys.split(' ').map((key, index) => (
            <kbd key={`${name}-${key}-${index}`}>{localize(key)}</kbd>
          ))}
        </span>
      </PrefRow>
    ))

  return (
    <>
      <PrefSection title="窗口">{rows(WINDOW_KEYS)}</PrefSection>
      <PrefSection title="会话">{rows(CHAT_KEYS)}</PrefSection>
    </>
  )
}
