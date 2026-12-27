import { useEffect, useRef, useState, type ReactNode } from 'react'
import { MotionConfig, motion } from 'motion/react'
import {
  ArrowRight,
  Bot,
  Boxes,
  Check,
  ChevronRight,
  CircleCheck,
  Clock,
  Copy,
  Download,
  FileCode2,
  GitBranch,
  GitPullRequest,
  Layers,
  Lock,
  Menu,
  Monitor,
  Play,
  Route,
  ShieldCheck,
  Sparkles,
  Terminal,
  Workflow,
  X,
} from 'lucide-react'
import { Button } from './components/ui/button'
import { Badge } from './components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs'
import { Marquee } from './components/ui/marquee'
import { SpotlightCard } from './components/ui/spotlight-card'
import { cn } from './lib/utils'

const NAV = [
  { href: '#scheme', label: '方案' },
  { href: '#system-one', label: 'System One' },
  { href: '#tour', label: '界面' },
  { href: '#workflow', label: '交付' },
  { href: '#features', label: '配套' },
  { href: '#start', label: '开始使用' },
]

const ENGINES = [
  'PI',
  'DeepSeek Harness',
  'OpenCode v2',
  'OpenCode',
  'Claude Code',
  'Codex',
  'Gemini CLI',
  'OpenAI Chat Completions',
  'OpenAI Responses',
  'OpenCode Go',
  'System One · Jev',
]

type TourItem = {
  id: string
  index: string
  title: string
  short: string
  caption: string
  src: string
}

const TOUR: TourItem[] = [
  {
    id: 'agents',
    index: '01',
    title: 'Agents 引擎',
    short: '本机 CLI 探测与会话入口',
    caption: '统一探测 PI、DeepSeek Harness、OpenCode、Claude Code、Codex、Gemini CLI 与自定义 CLI 的状态和可用能力。',
    src: '/assets/screenshots/agents.webp',
  },
  {
    id: 'models',
    index: '02',
    title: '模型',
    short: '双协议、视觉与推理强度',
    caption: '模型列表与详情：上下文窗口、输入类型、推理强度、来源和探测结果。',
    src: '/assets/screenshots/models.webp',
  },
  {
    id: 'permissions',
    index: '03',
    title: '会话权限',
    short: '四档模式与审批边界',
    caption: '四档会话权限与全局默认分离：询问批准、接受编辑、替我批准、完全访问。',
    src: '/assets/screenshots/permissions.webp',
  },
  {
    id: 'orchestration',
    index: '04',
    title: '编排',
    short: '计划预演与受控调度',
    caption: '输入目标，先预演计划，再由受控调度器派发；需要审批的步骤会停下来等待确认。',
    src: '/assets/screenshots/orchestration.webp',
  },
  {
    id: 'bots',
    index: '05',
    title: 'Bots',
    short: '模型、工具与运行策略',
    caption: 'Bot 绑定默认模型、工具、模板和运行策略，待处理请求集中管理。',
    src: '/assets/screenshots/bots.webp',
  },
  {
    id: 'library',
    index: '06',
    title: '技能与 MCP',
    short: '技能库、插件与 MCP 连接',
    caption: '管理技能、MCP 服务器连接和本地声明式插件，不下载执行远程代码。',
    src: '/assets/screenshots/library.webp',
  },
]

function GithubIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <path d="M12 .5a11.5 11.5 0 0 0-3.6 22.4c.6.1.8-.2.8-.6v-2c-3.3.7-4-1.4-4-1.4-.6-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .4.2.7.8.6A11.5 11.5 0 0 0 12 .5Z" />
    </svg>
  )
}

function Container({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('mx-auto w-[min(1140px,calc(100%-40px))] sm:w-[min(1140px,calc(100%-48px))]', className)}>{children}</div>
}

function Reveal({
  children,
  className,
  delay = 0,
}: {
  children: ReactNode
  className?: string
  delay?: number
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 18 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-8% 0px' }}
      transition={{ duration: 0.55, delay, ease: [0.22, 1, 0.36, 1] }}
      className={className}
    >
      {children}
    </motion.div>
  )
}

function Kicker({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p className={cn('mb-3.5 font-mono text-[11px] font-medium uppercase tracking-[0.1em] text-mint', className)}>
      {children}
    </p>
  )
}

function WindowBar({ title, right }: { title: string; right?: string }) {
  return (
    <div className="flex h-10 items-center gap-2.5 border-b border-line bg-gradient-to-b from-[#131e1f] to-[#0f1819] px-3.5">
      <span className="flex gap-1.5">
        <i className="size-2.5 rounded-full bg-[#ff7b72]" />
        <i className="size-2.5 rounded-full bg-amber" />
        <i className="size-2.5 rounded-full bg-mint" />
      </span>
      <span className="text-[12px] font-semibold text-ink-2">{title}</span>
      {right ? (
        <span className="ml-auto rounded-full border border-line bg-black/25 px-2.5 py-0.5 font-mono text-[10px] text-muted">
          {right}
        </span>
      ) : null}
    </div>
  )
}

function CodeBlock({
  id,
  lines,
  label,
}: {
  id: string
  lines: ReactNode[]
  label: string
}) {
  const [copied, setCopied] = useState(false)
  const text = lines.map((line) => (typeof line === 'string' ? line : '')).join('\n')
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(document.getElementById(id)?.innerText ?? '')
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      /* ignore */
    }
  }
  return (
    <div className="overflow-hidden rounded-2xl border border-line-strong bg-[#080d0e] shadow-[0_30px_70px_-40px_rgba(0,0,0,0.9)]">
      <div className="flex items-center justify-between border-b border-line px-4 py-2.5 font-mono text-[11.5px] text-muted">
        <span>{label}</span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-white/[0.04] px-2 py-1 text-[10.5px] text-ink-2 transition-colors hover:bg-white/10"
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre
        id={id}
        className="overflow-x-auto p-4 font-mono text-[12px] leading-[1.9] text-[#d3e2de]"
      >
        {lines.map((line, i) => (
          <div key={i}>{line}</div>
        ))}
      </pre>
    </div>
  )
}

function DemoBlock() {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const video = ref.current
    if (!video) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      video.pause()
      return
    }
    video.play().catch(() => {})
    if (!('IntersectionObserver' in window)) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) video.play().catch(() => {})
        else video.pause()
      },
      { threshold: 0.08 },
    )
    observer.observe(video)
    return () => observer.disconnect()
  }, [])
  return (
    <video
      ref={ref}
      className="block aspect-[16/10] w-full bg-[#0b1213] object-cover object-left-top"
      autoPlay
      muted
      loop
      playsInline
      preload="metadata"
      poster="/assets/demo-poster.webp"
      aria-label="Matrix Agent 操作演示"
    >
      <source src="/assets/demo.webm" type="video/webm" />
    </video>
  )
}

function Navbar({ onPlayDemo }: { onPlayDemo: () => void }) {
  const [open, setOpen] = useState(false)
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])
  return (
    <header className="sticky top-0 z-40 pt-3">
      <Container>
        <div
          className={cn(
            'flex h-14 items-center gap-4 rounded-2xl border border-line bg-[#070b0c]/95 px-3.5 transition-shadow duration-200 sm:px-4',
            scrolled && 'shadow-[0_18px_50px_-20px_rgba(0,0,0,0.85)]',
          )}
        >
          <a href="#top" className="flex items-center gap-2.5 text-[15.5px] font-semibold tracking-[-0.02em]">
            <img src="/assets/mark.svg" width={30} height={30} alt="" className="rounded-lg" />
            Matrix Agent
          </a>
          <nav className="ml-3 hidden items-center gap-5 text-[13.5px] text-muted lg:flex" aria-label="主导航">
            {NAV.map((item) => (
              <a key={item.href} href={item.href} className="transition-colors hover:text-ink">
                {item.label}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <a
              href="https://github.com/h995466039/Matrix-Agent"
              target="_blank"
              rel="noreferrer"
              className="hidden h-9 items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-muted transition-colors hover:bg-white/[0.05] hover:text-ink sm:inline-flex"
            >
              <GithubIcon className="size-4" />
              GitHub
            </a>
            <Button asChild size="sm" className="shimmer-btn">
              <a href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">
                下载 Windows 版
              </a>
            </Button>
            <button
              type="button"
              aria-label="打开导航"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
              className="grid size-9 place-items-center rounded-lg border border-line text-ink-2 lg:hidden"
            >
              {open ? <X className="size-4" /> : <Menu className="size-4" />}
            </button>
          </div>
        </div>
        {open ? (
          <nav className="mt-2 grid gap-1 rounded-2xl border border-line-strong bg-panel p-2 text-sm text-ink-2 lg:hidden">
            {NAV.map((item) => (
              <a
                key={item.href}
                href={item.href}
                onClick={() => setOpen(false)}
                className="rounded-lg px-3 py-2.5 hover:bg-white/[0.05]"
              >
                {item.label}
              </a>
            ))}
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onPlayDemo()
              }}
              className="rounded-lg px-3 py-2.5 text-left hover:bg-white/[0.05]"
            >
              播放 16 秒演示
            </button>
          </nav>
        ) : null}
      </Container>
    </header>
  )
}

const SCHEME_CARDS = [
  {
    num: '01',
    tag: '协作空间',
    icon: Boxes,
    title: '多个仓库，同一个任务上下文',
    text: '把本地 Git 仓库编进同一个协作空间。每个成员项目有自己的分支和 worktree，空间可为成员创建独立 linked worktree；会话和工具按成员项目校验权限。跨仓接口用契约交接，按项目汇总分析、步骤和证据。',
    visual: 'repos',
  },
  {
    num: '02',
    tag: 'System One',
    icon: Sparkles,
    title: '先做判断，再谈怎么分发',
    text: '协调员要频繁判断任务类型、优先级、哪些仓库参与、风险高低、是否升级人工。把空间、任务、仓库和近期状态作为 state 交给 System One 模型，choice / score / noul 直接返回类型化答案、概率和置信度。',
    visual: 'questions',
  },
  {
    num: '03',
    tag: '协调与分发',
    icon: Route,
    title: '把判断落成计划、任务板和派发',
    text: '协调员根据建议排计划、定契约、拆步骤，再按仓库把步骤分派给对应的 Agent 会话或新启动的 worker。执行层用 Collab 的 Run / Task / Message / Dispatch / Worker / Gate 管理任务板和通信。',
    visual: 'flow',
  },
  {
    num: '04',
    tag: '隔离与验收',
    icon: ShieldCheck,
    title: '各自干活，靠契约和门禁收口',
    text: '多仓改动靠契约版本对齐；联合测试按提交准备快照并校验结果；交付把步骤、契约、尝试、检查和公开记录固化成修订。门禁检查在途作业、验证与待办，签收只冻结记录，不合并、不推送。',
    visual: 'gates',
  },
] as const

function SchemeVisual({ kind }: { kind: (typeof SCHEME_CARDS)[number]['visual'] }) {
  if (kind === 'repos') {
    return (
      <div className="mt-auto pt-6" aria-hidden="true">
        <div className="flex flex-wrap gap-2">
          {['matrix-relay', 'docs-site', 'api-gateway'].map((repo) => (
            <span key={repo} className="rounded-lg border border-line-strong bg-white/[0.04] px-2.5 py-1 font-mono text-[11px] text-ink-2">
              {repo}
            </span>
          ))}
        </div>
        <div className="my-2 ml-4 font-mono text-xs text-dim">→</div>
        <div className="flex flex-wrap gap-2">
          {['成员权限校验', '空间独立 worktree', '契约 v2', '联合测试'].map((chip) => (
            <span key={chip} className="rounded-lg border border-mint/28 bg-mint/[0.08] px-2.5 py-1 font-mono text-[11px] text-mint">
              {chip}
            </span>
          ))}
        </div>
      </div>
    )
  }
  if (kind === 'questions') {
    const rows = [
      ['分诊', 'task_type = build · 0.91'],
      ['选仓', 'matrix-relay 0.88 · docs-site 0.71'],
      ['升级', 'needs_human = 0.18'],
      ['分发', 'next_action = dispatch_analysis · 0.84'],
    ]
    return (
      <div className="mt-auto overflow-hidden rounded-xl border border-line bg-[#070c0d] pt-1.5" aria-hidden="true">
        {rows.map(([label, value], i) => (
          <div key={label} className={cn('flex items-center gap-3 px-3 py-2 text-[11px]', i > 0 && 'border-t border-line')}>
            <span className="w-9 shrink-0 text-muted">{label}</span>
            <code className="truncate bg-transparent p-0 font-mono text-[11px] text-ink-2">{value}</code>
          </div>
        ))}
      </div>
    )
  }
  if (kind === 'flow') {
    const steps = ['建议', 'Plan', 'Task', 'Dispatch', 'Worker', 'Gate']
    return (
      <div className="mt-auto flex flex-wrap items-center gap-1.5 rounded-xl border border-line bg-[#070c0d] p-3" aria-hidden="true">
        {steps.map((step, i) => (
          <span key={step} className="flex items-center gap-1.5">
            <span
              className={cn(
                'rounded-md border px-2 py-1 font-mono text-[11px]',
                step === 'Gate'
                  ? 'border-amber/32 bg-amber/[0.08] text-amber'
                  : 'border-line-strong bg-white/[0.035] text-ink-2',
              )}
            >
              {step}
            </span>
            {i < steps.length - 1 ? <ArrowRight className="size-3 text-dim" /> : null}
          </span>
        ))}
      </div>
    )
  }
  return (
    <div className="mt-auto flex flex-wrap gap-2 pt-4" aria-hidden="true">
      {['契约冻结 v2', '联合测试 passed', '交付修订 v2', '门禁放行', '签收冻结'].map((chip) => (
        <span key={chip} className="rounded-lg border border-mint/28 bg-mint/[0.08] px-2.5 py-1 font-mono text-[11px] text-mint">
          {chip}
        </span>
      ))}
    </div>
  )
}

function FlowBoard() {
  const nodes = [
    { icon: Boxes, title: '任务进入空间', sub: '多项目成员与范围', color: 'text-mint border-mint/30 bg-mint/[0.08]' },
    { icon: Sparkles, title: 'System One 判断', sub: '分诊 · 选仓 · 风险', color: 'text-violet border-violet/30 bg-violet/[0.08]' },
    { icon: Workflow, title: '协调员编排', sub: '计划 · 契约 · 步骤', color: 'text-amber border-amber/30 bg-amber/[0.08]' },
    { icon: Route, title: '分发与隔离执行', sub: 'Agent / Worker / worktree', color: 'text-blue border-blue/30 bg-blue/[0.08]' },
    { icon: ShieldCheck, title: '验收与交付', sub: '联合测试 · 门禁 · 签收', color: 'text-mint border-mint/30 bg-mint/[0.08]' },
  ]
  return (
    <div className="relative overflow-hidden rounded-2xl border border-line bg-gradient-to-b from-white/[0.045] to-white/[0.012] p-4 sm:p-6">
      <div className="pointer-events-none absolute inset-x-8 top-[54px] hidden h-px bg-gradient-to-r from-mint/50 via-amber/35 to-mint/15 md:block" />
      <div className="grid gap-3 md:grid-cols-5">
        {nodes.map((node, i) => (
          <div key={node.title} className="relative rounded-xl border border-line bg-[#080d0f]/80 p-3.5">
            <div className="flex items-center gap-2">
              <span className={cn('grid size-8 place-items-center rounded-lg border', node.color)}>
                <node.icon className="size-4" />
              </span>
              <span className="ml-auto font-mono text-[10px] text-dim">0{i + 1}</span>
            </div>
            <p className="mt-3 text-[13.5px] font-semibold text-ink">{node.title}</p>
            <p className="mt-1 font-mono text-[10.5px] leading-relaxed text-dim">{node.sub}</p>
          </div>
        ))}
      </div>
    </div>
  )
}

function SystemOneConsole() {
  const rows = [
    { type: 'choice', name: 'next_action', q: '下一步该做什么？', answer: 'dispatch_analysis', score: '0.84', color: 'mint' },
    { type: 'choice', name: 'repos', q: '哪些仓库先参与分析？', answer: 'matrix-relay · docs-site', score: '0.88', color: 'amber' },
    { type: 'score', name: 'risk', q: '这次改动的风险等级', answer: '中风险', score: '0.72', color: 'violet' },
    { type: 'noul', name: 'needs_human', q: '需要人工确认后再继续？', answer: '0.18', note: '低', score: '', color: 'mint' },
  ]
  const colorMap: Record<string, string> = {
    mint: 'border-mint/25 bg-mint/[0.08] text-mint',
    amber: 'border-amber/28 bg-amber/[0.08] text-amber',
    violet: 'border-violet/30 bg-violet/[0.08] text-violet',
  }
  return (
    <div className="beam overflow-hidden rounded-2xl border border-line-strong bg-gradient-to-b from-[#111a1c] to-[#0a1112] shadow-[0_40px_100px_-45px_rgba(0,0,0,0.95)]" style={{ ['--beam-color' as string]: '#b1a0ff', ['--beam-color-2' as string]: '#63e6c4', ['--beam-duration' as string]: '9s' }}>
      <div className="flex items-center justify-between border-b border-line bg-white/[0.025] px-4.5 py-3.5">
        <span className="inline-flex items-center gap-2 font-mono text-[10px] tracking-[0.1em] text-violet">
          <i className="size-1.5 rounded-full bg-violet shadow-[0_0_0_3px_rgba(177,160,255,0.16)]" />
          SYSTEM ONE ADVISOR
        </span>
        <code className="border-0 bg-transparent p-0 font-mono text-[11px] text-muted">jev-latest</code>
      </div>
      <div className="flex items-baseline gap-2.5 border-b border-line px-4.5 py-3">
        <span className="font-mono text-[9.5px] tracking-[0.1em] text-dim">STATE</span>
        <code className="truncate border-0 bg-transparent p-0 font-mono text-[11px] text-muted">space: matrix-relay · 3 repos · task: 修复 slugify 边界</code>
      </div>
      <div className="grid px-4.5 py-2">
        {rows.map((row, i) => (
          <div key={row.name} className={cn('grid grid-cols-[52px_1fr_auto] items-center gap-3 py-3', i > 0 && 'border-t border-line')}>
            <span className={cn('rounded-md border py-1 text-center font-mono text-[9.5px]', colorMap[row.color])}>{row.type}</span>
            <div className="min-w-0">
              <b className="block font-mono text-[11.5px] font-medium text-ink">{row.name}</b>
              <small className="mt-0.5 block text-[10.5px] text-dim">{row.q}</small>
            </div>
            <div className="text-right">
              <span className="whitespace-nowrap text-[12px] text-ink-2">{row.answer}</span>
              {row.score ? <em className="ml-1.5 font-mono text-[10.5px] not-italic text-mint">{row.score}</em> : null}
              {row.note ? <em className="ml-1.5 font-mono text-[10.5px] not-italic text-mint">{row.note}</em> : null}
            </div>
          </div>
        ))}
      </div>
      <div className="flex items-start gap-2.5 border-t border-line bg-mint/[0.06] px-4.5 py-3.5">
        <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-mint/15 text-mint">
          <Check className="size-3" />
        </span>
        <div>
          <b className="block text-[12.5px] text-ink">协调员据此分发</b>
          <small className="mt-0.5 block text-[11.5px] leading-relaxed text-muted">
            先向 matrix-relay 与 docs-site 派发只读分析；risk = 中风险，无需升级人工；分析和计划回报后再决定契约与写步骤。
          </small>
        </div>
      </div>
    </div>
  )
}

function WorkflowSteps() {
  const steps = [
    ['任务进入协作空间', '任务带上目标、范围与成员仓库进入空间；协调员准备首轮分析与分工。'],
    ['System One 先做分诊', '判断任务类型、参与仓库、优先级、风险与是否升级人工，返回类型化答案、概率和置信度；低置信度交回规则或人工确认。'],
    ['排计划、定契约、分发', '协调员汇总只读分析，形成带步骤和跨仓契约的计划；确认后按仓库把步骤分派给对应 Agent 会话或新 worker，各自在隔离 worktree 执行。'],
    ['验证、交付、签收', '契约冻结，联合测试按提交准备快照并校验结果；交付把检查与公开记录固化成修订。门禁放行后由人签收，签收只冻结记录，不合并、不推送。'],
  ]
  return (
    <ol className="mt-8 grid gap-5.5">
      {steps.map(([title, text], i) => (
        <li key={title} className="grid grid-cols-[34px_1fr] items-start gap-4">
          <span className="grid size-[34px] place-items-center rounded-full border border-mint/40 bg-[#0b1515] font-mono text-[11.5px] text-mint">
            0{i + 1}
          </span>
          <div>
            <h3 className="mt-0.5 text-[16.5px] font-semibold tracking-[-0.015em] text-white">{title}</h3>
            <p className="mt-1 text-[13.5px] leading-relaxed text-muted">{text}</p>
          </div>
        </li>
      ))}
    </ol>
  )
}

function DeliveryCard() {
  const files = [
    ['matrix-relay/src/slug.js', '+4', '−1'],
    ['matrix-relay/test/slug.test.mjs', '+19', '−0'],
    ['docs-site/docs/api.md', '+6', '−2'],
  ]
  return (
    <div className="relative overflow-hidden rounded-2xl border border-line-strong bg-gradient-to-b from-[#0f191a] to-[#0a1112] shadow-[0_40px_100px_-45px_rgba(0,0,0,0.95)]">
      <div className="flex items-center justify-between gap-3 border-b border-line bg-white/[0.025] px-5 py-4.5">
        <div>
          <span className="mb-1 block font-mono text-[10px] uppercase tracking-[0.1em] text-muted">跨仓交付记录</span>
          <strong className="text-[19px] font-semibold tracking-[-0.02em] text-white">v2 · 待签收</strong>
        </div>
        <span className="whitespace-nowrap rounded-full border border-mint/30 bg-mint/[0.08] px-2.5 py-1 font-mono text-[10.5px] text-mint">
          隔离 worktree × 2
        </span>
      </div>
      <div className="grid gap-2.5 border-b border-line px-5 py-4.5 text-[13px]">
        {[
          ['任务', '跨仓修复 slugify 并同步文档示例', false],
          ['成员项目', 'matrix-relay · docs-site', false],
          ['跨仓契约', 'docs-site ↔ matrix-relay · v2 已冻结', true],
          ['基线', 'main × 2 · 源仓 HEAD 未移动', true],
        ].map(([k, v, mono]) => (
          <div key={String(k)} className="grid grid-cols-[72px_1fr] items-baseline gap-3">
            <span className="text-[12px] text-dim">{k}</span>
            {mono ? (
              <code className="border-0 bg-transparent p-0 font-mono text-[11.5px] text-ink-2">{v}</code>
            ) : (
              <b className="font-medium text-ink-2">{v}</b>
            )}
          </div>
        ))}
      </div>
      <div className="grid gap-0.5 border-b border-line px-5 py-2">
        {files.map(([file, plus, minus]) => (
          <div key={file} className="flex items-center gap-2.5 py-1.5 font-mono text-[11.5px]">
            <code className="flex-1 truncate border-0 bg-transparent p-0 text-ink-2">{file}</code>
            <span className="text-mint">{plus}</span>
            <span className="text-[#f09a9a]">{minus}</span>
          </div>
        ))}
      </div>
      <div className="grid gap-2.5 border-b border-line px-5 py-4">
        {[
          ['联合测试', 'passed · 6 passed · 0 failed'],
          ['决定记录', 'dispatch_analysis → 契约对齐 → 返工 v1 → v2'],
        ].map(([k, v]) => (
          <div key={k} className="flex items-baseline gap-2.5 text-[12.5px]">
            <i className="size-1.5 shrink-0 self-center rounded-full bg-mint" />
            <span className="w-14 shrink-0 text-[12px] text-dim">{k}</span>
            <b className="font-mono text-[11.5px] font-medium text-ink-2">{v}</b>
          </div>
        ))}
      </div>
      <p className="px-5 pb-4.5 pt-3.5 text-[12.5px] leading-relaxed text-muted">
        签收只冻结这份跨仓记录，不会合并或推送。可按项目查看完整文件证据和交接包。
      </p>
    </div>
  )
}

function FeaturesBento() {
  const cards = [
    {
      span: 'md:col-span-5',
      icon: ShieldCheck,
      color: 'amber',
      title: '权限、审批与脱敏审计',
      text: '四档会话权限按会话设置，全局默认只影响新建会话。需要确认的工具调用会出现在时间线和 Ctrl+I 跨会话待办面板；所有调用写入脱敏审计，full_access 有明确提示。',
      visual: (
        <div className="mt-5" aria-hidden="true">
          <div className="flex flex-wrap gap-1.5">
            {['询问批准', '接受编辑', '替我批准', '完全访问'].map((m, i) => (
              <span key={m} className={cn('rounded-lg border px-2 py-1 text-[11.5px]', i === 0 ? 'border-mint/40 bg-mint/10 text-mint' : 'border-line bg-white/[0.025] text-muted')}>
                {m}
              </span>
            ))}
          </div>
          <div className="mt-3 rounded-[10px] border border-amber/28 bg-amber/[0.06] px-3 py-2.5">
            <div className="flex items-center gap-1.5 text-[11.5px] text-amber">
              <i className="size-1.5 rounded-full bg-amber shadow-[0_0_0_3px_rgba(255,196,119,0.18)]" />
              等待批准 <code className="border-0 bg-transparent p-0 font-mono text-[10.5px] text-muted">studio_run_command</code>
            </div>
            <div className="mt-2 flex justify-end gap-1.5 text-[10.5px]">
              <span className="rounded-md border border-line-strong px-2 py-0.5 text-ink-2">拒绝</span>
              <span className="rounded-md bg-mint px-2 py-0.5 font-semibold text-[#04211a]">批准一次</span>
            </div>
          </div>
        </div>
      ),
    },
    {
      span: 'md:col-span-7',
      icon: Layers,
      color: 'violet',
      title: 'MCP、技能、插件与 Orca 导入',
      text: '真实 MCP 客户端支持 stdio 与 HTTP，能检测连接、同步工具、调用工具并读取资源和提示词。技能库和插件市场只收本地声明式扩展，不下载或执行远程代码；设置里可以只读扫描 Orca 配置，导入项目、供应商、SSH、Bot 和自动化。',
      visual: (
        <div className="mt-5 flex flex-wrap gap-2" aria-hidden="true">
          {['MCP stdio / HTTP', 'Resources & Prompts', '技能库', '本地声明式插件', 'Orca 只读导入'].map((p) => (
            <span key={p} className="rounded-full border border-line bg-white/[0.03] px-2.5 py-1 font-mono text-[10.5px] text-ink-2">{p}</span>
          ))}
        </div>
      ),
    },
    {
      span: 'md:col-span-4',
      icon: FileCode2,
      color: 'blue',
      title: '编辑器与外部 LSP',
      text: 'Monaco 编辑器接入本机语言服务器，提供诊断、补全、悬停与跳转；测试面板和 Node Inspector 断点调试在同一处。',
      visual: (
        <ul className="mt-4 grid gap-1.5 text-[12.5px] leading-relaxed text-ink-2" aria-hidden="true">
          {['Python / Java / Go / Rust / TypeScript / JavaScript', '识别 npm test、pytest、go test、cargo test'].map((li) => (
            <li key={li} className="relative pl-3.5 before:absolute before:left-0 before:top-[7px] before:size-1 before:rounded-full before:bg-mint/80">
              {li}
            </li>
          ))}
        </ul>
      ),
    },
    {
      span: 'md:col-span-4',
      icon: Terminal,
      color: 'mint',
      title: '终端、浏览器与 SSH',
      text: '真实 PTY 终端和 xterm，可在受控 worktree 中启动；内嵌 Edge/Chrome 浏览器支持多标签与 Console；SSH 工作台基于系统 OpenSSH，支持远程文件、worktree 和端口转发。',
      visual: (
        <div className="mt-4 overflow-x-auto rounded-[10px] border border-line bg-[#070c0d] px-3.5 py-3 font-mono text-[11.5px] leading-[1.8] text-[#b9cbc6]" aria-hidden="true">
          <div><span className="text-mint">$</span> npm test</div>
          <div className="text-[#7fe3c6]">✓ 48 passed · worktree/feat-slugify</div>
        </div>
      ),
    },
    {
      span: 'md:col-span-4',
      icon: Clock,
      color: 'amber',
      title: '自动化、预检与重试',
      text: '自动化支持自定义 RRULE（IANA 时区、跨夏令时），运行前真实执行预检命令，失败按固定退避重试；应用关闭期间不会触发，也不会假装跑过。',
      visual: (
        <div className="mt-4 rounded-[10px] border border-line bg-[#070c0d] p-3" aria-hidden="true">
          <code className="block overflow-x-auto border-0 bg-transparent p-0 font-mono text-[10.5px] text-ink-2">FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9</code>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {['预检通过', '重试 1/3', '已记录'].map((s) => (
              <span key={s} className="rounded-full border border-mint/22 bg-mint/10 px-2 py-0.5 text-[10.5px] text-mint">{s}</span>
            ))}
          </div>
        </div>
      ),
    },
    {
      span: 'md:col-span-5',
      icon: Monitor,
      color: 'blue',
      title: 'Windows 桌面壳，自带运行时',
      text: 'Tauri 2 打包为便携 ZIP 或 NSIS 安装包，内置 Node 运行时、前后端产物和零额外依赖的 matrix CLI。GitHub Actions 在 Windows 上自动构建，推 v* 标签发布 Release。',
      visual: (
        <div className="mt-4 overflow-x-auto rounded-[10px] border border-line bg-[#070c0d] px-3.5 py-3 font-mono text-[11.5px] leading-[1.8] text-[#b9cbc6]" aria-hidden="true">
          <div><span className="text-mint">&gt;</span> .\matrix.cmd status</div>
          <div className="text-[#7fe3c6]">✓ 127.0.0.1:4080 · v0.2.0 · portable</div>
        </div>
      ),
    },
    {
      span: 'md:col-span-7',
      icon: Lock,
      color: 'mint',
      title: '本地优先的边界',
      text: '界面连接本机 127.0.0.1:4080，任务、审批和交付记录保存在本机 SQLite。外部密钥只通过 env:MATRIX_STUDIO_KEY_<NAME> 引用，页面不收明文，数据库不保存。',
      visual: (
        <div className="mt-5 flex flex-wrap gap-2" aria-hidden="true">
          {['控制面只监听回环地址', 'operator 与 Agent Session 令牌分离', '日志脱敏', '进程树退出清理'].map((p) => (
            <span key={p} className="rounded-full border border-line bg-white/[0.03] px-2.5 py-1 font-mono text-[10.5px] text-ink-2">{p}</span>
          ))}
        </div>
      ),
    },
  ]
  return (
    <div className="grid gap-4 md:grid-cols-12">
      {cards.map((card, i) => (
        <Reveal key={card.title} delay={(i % 3) * 0.05} className={cn('min-w-0', card.span)}>
          <SpotlightCard className="flex h-full flex-col p-6 sm:p-6.5">
            {card.icon ? (
              <div className="mb-3.5 flex items-center gap-2.5">
                <span
                  className={cn(
                    'grid size-[34px] shrink-0 place-items-center rounded-[10px]',
                    card.color === 'mint' && 'bg-mint/12 text-mint',
                    card.color === 'amber' && 'bg-amber/12 text-amber',
                    card.color === 'blue' && 'bg-blue/12 text-blue',
                    card.color === 'violet' && 'bg-violet/12 text-violet',
                  )}
                >
                  <card.icon className="size-[18px]" />
                </span>
                <h3 className="text-[17.5px] font-semibold tracking-[-0.02em] text-white">{card.title}</h3>
              </div>
            ) : null}
            <p className="text-[13.5px] leading-[1.75] text-muted">{card.text}</p>
            {card.visual}
          </SpotlightCard>
        </Reveal>
      ))}
    </div>
  )
}

function CircularIcon({ color, children }: { color: string; children: ReactNode }) {
  const map: Record<string, string> = {
    mint: 'bg-mint/12 text-mint',
    amber: 'bg-amber/12 text-amber',
    blue: 'bg-blue/12 text-blue',
    violet: 'bg-violet/12 text-violet',
  }
  return <span className={cn('grid size-[34px] shrink-0 place-items-center rounded-[10px]', map[color])}>{children}</span>
}

export default function App() {
  const [demoOpen, setDemoOpen] = useState(false)
  const [shot, setShot] = useState<TourItem | null>(null)

  return (
    <MotionConfig reducedMotion="user">
      <div id="top" className="min-h-screen overflow-x-clip bg-bg text-ink selection:bg-mint/25">
        <Navbar onPlayDemo={() => setDemoOpen(true)} />

        <main>
          {/* Hero */}
          <section className="relative overflow-hidden pb-14 pt-14 sm:pb-16 sm:pt-20 lg:pt-24">
            <div className="pointer-events-none absolute inset-0 -z-0">
              <div className="hero-glow absolute inset-0" />
              <div className="aurora-blob aurora-blob-a" />
              <div className="aurora-blob aurora-blob-b" />
              <div className="grid-pattern absolute inset-0" />
            </div>

            <Container className="relative z-10">
              <div className="mx-auto max-w-[880px] text-center">
                <Reveal>
                  <Badge className="mx-auto border-line-strong">
                    <i className="size-[7px] rounded-full bg-mint dot-pulse" />
                    0.2.0 候选版 · Windows x64 · 本地运行 · 源码公开
                  </Badge>
                </Reveal>
                <Reveal delay={0.06}>
                  <h1 className="mt-6 text-[clamp(2.55rem,7vw,5.5rem)] font-bold leading-[1.03] tracking-[-0.05em] text-white">
                    Agent 可以改代码，
                    <br />
                    <span className="text-gradient">别直接动我的主仓库。</span>
                  </h1>
                </Reveal>
                <Reveal delay={0.12}>
                  <p className="mx-auto mt-5 max-w-[690px] text-[16px] leading-[1.8] text-muted sm:text-[17.5px]">
                    Matrix Agent 是一个本地运行的<span className="text-ink-2">多项目协作工作台</span>。一个协作空间接入多个仓库：System One 模型先做结构化判断——任务分诊、选仓、排序、风险与人工升级——协调员据此排计划、定契约、拆任务，分发给不同的 Agent 和隔离 worktree，再用任务板、联合测试与验收门把结果收拢。
                  </p>
                </Reveal>
                <Reveal delay={0.18}>
                  <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
                    <Button asChild size="lg" className="shimmer-btn">
                      <a href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">
                        下载 Windows 版
                        <Download className="size-4" />
                      </a>
                    </Button>
                    <Button size="lg" variant="outline" onClick={() => setDemoOpen(true)}>
                      <Play className="size-4" />
                      播放 16 秒演示
                    </Button>
                  </div>
                </Reveal>
                <Reveal delay={0.24}>
                  <ul className="mt-6 flex flex-wrap items-center justify-center gap-x-5 gap-y-2.5 text-[13px] text-ink-2">
                    {['多项目协作空间', 'System One 辅助决策', '隔离 worktree 与跨仓契约', '任务板 · 分发 · 验收门'].map((item) => (
                      <li key={item} className="inline-flex items-center gap-1.5">
                        <Check className="size-3.5 text-mint" strokeWidth={2.5} />
                        {item}
                      </li>
                    ))}
                  </ul>
                </Reveal>
              </div>

              <Reveal delay={0.1} className="relative mx-auto mt-12 max-w-[1080px] sm:mt-14">
                <div className="beam rounded-[19px]" style={{ ['--beam-color' as string]: '#63e6c4', ['--beam-color-2' as string]: '#ffc477', ['--beam-duration' as string]: '8s' }}>
                  <div className="relative overflow-hidden rounded-[19px] border border-line-strong bg-[#0c1415] terminal-shadow">
                    <WindowBar title="Matrix Agent · 操作演示" right="16s 循环演示" />
                    <div className="relative">
                      <DemoBlock />
                      <button
                        type="button"
                        onClick={() => setDemoOpen(true)}
                        className="absolute bottom-4 left-4 inline-flex items-center gap-1.5 rounded-lg border border-white/20 bg-[#080e0f]/85 px-3 py-2 text-[12px] font-medium text-ink transition-colors hover:border-mint/50 hover:bg-[#080e0f]"
                      >
                        <Play className="size-3.5" />
                        放大观看
                      </button>
                    </div>
                  </div>
                </div>
                <div className="pointer-events-none absolute -left-4 top-14 hidden items-center gap-2.5 rounded-xl border border-mint/28 bg-[#0a1314] px-3.5 py-2.5 shadow-xl xl:flex">
                  <span className="grid size-7 place-items-center rounded-lg bg-mint/14 text-mint">
                    <Check className="size-4" strokeWidth={2.4} />
                  </span>
                  <span>
                    <b className="block text-[11.5px] leading-tight">源仓 HEAD 没动</b>
                    <small className="block text-[10px] leading-tight text-muted">改动只在隔离 worktree</small>
                  </span>
                </div>
                <div className="pointer-events-none absolute -right-4 bottom-12 hidden items-center gap-2.5 rounded-xl border border-mint/28 bg-[#0a1314] px-3.5 py-2.5 shadow-xl xl:flex">
                  <span className="grid size-7 place-items-center rounded-lg bg-amber/14 text-amber">
                    <Layers className="size-4" />
                  </span>
                  <span>
                    <b className="block text-[11.5px] leading-tight">签收只是冻结记录</b>
                    <small className="block text-[10px] leading-tight text-muted">合并和推送由你决定</small>
                  </span>
                </div>
              </Reveal>
            </Container>
          </section>

          {/* Engine marquee */}
          <div className="border-y border-line bg-bg-2 py-4">
            <Container className="mb-3 flex items-center justify-between gap-4">
              <span className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-dim">可接入的引擎与模型</span>
              <span className="hidden font-mono text-[10.5px] text-dim sm:block">PI · DSH · OpenCode · OpenAI · System One</span>
            </Container>
            <Marquee duration={40}>
              {ENGINES.map((engine) => (
                <span key={engine} className="mx-6 inline-flex shrink-0 items-center gap-2.5 font-mono text-[12px] text-muted">
                  <i className="size-1.5 rounded-full bg-mint/60" />
                  {engine}
                </span>
              ))}
            </Marquee>
          </div>

          {/* Scheme */}
          <section id="scheme" className="relative py-24 sm:py-28">
            <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(720px_420px_at_8%_0%,rgba(99,230,196,0.06),transparent_66%)]" />
            <Container className="relative">
              <Reveal className="max-w-[720px]">
                <Kicker>核心方案</Kicker>
                <h2 className="text-[clamp(2rem,4vw,3.1rem)] font-semibold leading-[1.15] tracking-[-0.04em] text-white">
                  多项目协作，
                  <br />
                  难点在判断和分发。
                </h2>
                <p className="mt-4 text-[16px] leading-[1.8] text-muted">
                  让模型写代码已经是基础能力。真正麻烦的是：一个任务该叫哪些仓库参与、先做什么、接口怎么对、谁在哪个工作树里干、什么时候该停下来问人。Matrix Agent 把 System One 判断、协调员编排、任务分发和验收门放进同一套流程。
                </p>
              </Reveal>

              <Reveal className="mt-10">
                <FlowBoard />
              </Reveal>

              <div className="mt-5 grid gap-4 md:grid-cols-2">
                {SCHEME_CARDS.map((card, i) => (
                  <Reveal key={card.num} delay={(i % 2) * 0.06}>
                    <SpotlightCard className="relative flex h-full flex-col overflow-hidden p-7 sm:p-8">
                      <span className="pointer-events-none absolute right-5 top-1 font-mono text-[92px] font-medium leading-none tracking-[-0.06em] text-white/[0.045]">
                        {card.num}
                      </span>
                      <div className="relative z-10 flex flex-col">
                        <span className="mb-3.5 font-mono text-[11.5px] tracking-[0.06em] text-mint">
                          {card.num} · {card.tag}
                        </span>
                        <h3 className="text-[20px] font-semibold leading-snug tracking-[-0.022em] text-white">{card.title}</h3>
                        <p className="mt-2.5 text-[14.5px] leading-[1.78] text-muted">{card.text}</p>
                        <SchemeVisual kind={card.visual} />
                      </div>
                    </SpotlightCard>
                  </Reveal>
                ))}
              </div>
            </Container>
          </section>

          {/* System One */}
          <section id="system-one" className="relative py-24 sm:py-28">
            <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(680px_420px_at_88%_12%,rgba(177,160,255,0.075),transparent_66%)]" />
            <Container className="relative grid items-center gap-12 lg:grid-cols-[0.94fr_1.06fr] lg:gap-16">
              <Reveal>
                <Kicker>System One 辅助决策与分发</Kicker>
                <h2 className="text-[clamp(2rem,3.8vw,2.75rem)] font-semibold leading-[1.15] tracking-[-0.04em] text-white">
                  让 System One 模型，
                  <br />
                  给协调员当决策副手。
                </h2>
                <p className="mt-4 text-[16px] leading-[1.8] text-muted">
                  协调员要不断做小而具体的判断：任务先做哪个、哪些仓库参与、风险高不高、要不要升级人工、下一步是派发分析还是先澄清。Matrix Agent 把空间、任务、仓库和近期状态作为 <code className="rounded border border-line bg-white/[0.05] px-1.5 py-0.5 font-mono text-[0.85em] text-ink-2">state</code> 交给 TypeSafe Jev 这类 System One 模型，一次返回多个带概率和置信度的结构化答案。
                </p>
                <ul className="mt-6 grid gap-2.5">
                  {[
                    ['任务分诊', '判断任务类型、优先级与是否需要拆解。'],
                    ['选仓与排序', '建议哪些成员仓库参与分析、先推进哪个任务。'],
                    ['分发建议', '给出下一步动作：派发只读分析 / 制定计划 / 澄清 / 转人工。'],
                    ['风险与升级', '用 noul / score 给出人工确认概率；低于阈值时交回规则或人工。'],
                  ].map(([title, text]) => (
                    <li key={title} className="relative pl-4 text-[14px] leading-[1.72] text-ink-2 before:absolute before:left-0 before:top-[9px] before:size-[5px] before:rounded-full before:bg-violet">
                      <b className="font-semibold text-white">{title}</b>：{text}
                    </li>
                  ))}
                </ul>
                <p className="mt-6 border-t border-line pt-4 text-[12.5px] leading-relaxed text-dim">
                  每次判断附带模型、概率和置信度并写入协调记录；不替代审批、权限、契约和验收门。
                </p>
              </Reveal>
              <Reveal delay={0.08}>
                <SystemOneConsole />
              </Reveal>
            </Container>
          </section>

          {/* Tour */}
          <section id="tour" className="border-y border-line bg-bg-2 py-24 sm:py-28">
            <Container>
              <Reveal className="mb-10 flex flex-wrap items-end justify-between gap-5">
                <div className="max-w-[680px]">
                  <Kicker>真实界面</Kicker>
                  <h2 className="text-[clamp(2rem,4vw,3.1rem)] font-semibold leading-[1.15] tracking-[-0.04em] text-white">
                    这些页面都可以直接操作。
                  </h2>
                  <p className="mt-3.5 text-[16px] leading-[1.8] text-muted">
                    截图使用隔离的演示数据，点任意画面可放大查看。
                  </p>
                </div>
                <Button variant="outline" onClick={() => setDemoOpen(true)}>
                  <Play className="size-4" />
                  播放操作演示
                </Button>
              </Reveal>

              <Reveal>
                <Tabs defaultValue="agents" className="grid items-start gap-6 lg:grid-cols-[270px_minmax(0,1fr)] lg:gap-8">
                  <TabsList className="flex w-full flex-row gap-1.5 overflow-x-auto pb-1 lg:flex-col lg:gap-1 lg:overflow-visible lg:pb-0">
                    {TOUR.map((item) => (
                      <TabsTrigger key={item.id} value={item.id} className="w-auto shrink-0 border border-line bg-white/[0.02] px-3 py-2.5 lg:w-full lg:border-transparent lg:bg-transparent lg:px-3.5 lg:py-3">
                        <span className="font-mono text-[10.5px] text-dim group-data-[state=active]:text-mint">{item.index}</span>
                        <span>
                          <b className="block text-[13.5px] font-semibold">{item.title}</b>
                          <small className="mt-0.5 hidden text-[11.5px] text-dim lg:block">{item.short}</small>
                        </span>
                      </TabsTrigger>
                    ))}
                  </TabsList>
                  <div className="min-w-0">
                    {TOUR.map((item) => (
                      <TabsContent key={item.id} value={item.id}>
                        <button
                          type="button"
                          onClick={() => setShot(item)}
                          aria-label={`放大查看${item.title}`}
                          className="group block w-full cursor-zoom-in overflow-hidden rounded-2xl border border-line-strong bg-surface text-left shadow-[0_40px_90px_-40px_rgba(0,0,0,0.85),0_0_70px_-40px_rgba(99,230,196,0.35)]"
                        >
                          <WindowBar title={item.title} right="Matrix Agent · 演示数据" />
                          <img
                            src={item.src}
                            width={1600}
                            height={1000}
                            alt={item.title}
                            className="block aspect-[16/10] w-full object-cover object-left-top transition-transform duration-500 group-hover:scale-[1.012]"
                            loading="lazy"
                            decoding="async"
                          />
                        </button>
                        <p className="mt-3.5 min-h-[2.8em] px-1 text-[13px] leading-relaxed text-muted">{item.caption}</p>
                      </TabsContent>
                    ))}
                  </div>
                </Tabs>
              </Reveal>
            </Container>
          </section>

          {/* Workflow */}
          <section id="workflow" className="relative py-24 sm:py-28">
            <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(620px_420px_at_94%_40%,rgba(255,196,119,0.055),transparent_66%)]" />
            <Container className="relative grid items-start gap-12 lg:grid-cols-[0.92fr_1.08fr] lg:gap-16">
              <Reveal>
                <Kicker>跨仓任务怎么走完</Kicker>
                <h2 className="text-[clamp(2rem,3.8vw,2.75rem)] font-semibold leading-[1.15] tracking-[-0.04em] text-white">
                  从空间里的一个任务，
                  <br />
                  到可以签收的交付。
                </h2>
                <p className="mt-4 text-[16px] leading-[1.8] text-muted">
                  System One 辅助判断，协调员编排计划与契约，多 Agent 在各自隔离 worktree 并行执行，最后用联合测试和门禁收口。
                </p>
                <WorkflowSteps />
              </Reveal>
              <Reveal delay={0.08}>
                <DeliveryCard />
              </Reveal>
            </Container>
          </section>

          {/* Supporting capabilities */}
          <section id="features" className="border-y border-line bg-bg-2 py-24 sm:py-28">
            <div className="pointer-events-none absolute inset-x-0 bg-[radial-gradient(620px_420px_at_6%_12%,rgba(177,160,255,0.06),transparent_66%)]" />
            <Container className="relative">
              <Reveal className="mb-10 max-w-[720px]">
                <Kicker>配套能力</Kicker>
                <h2 className="text-[clamp(2rem,4vw,3rem)] font-semibold leading-[1.15] tracking-[-0.04em] text-white">
                  干活要用的工具，也都在手边。
                </h2>
                <p className="mt-3.5 text-[16px] leading-[1.8] text-muted">
                  协作空间、协调员和 Agent 会话需要的工具都在同一个桌面里，不用切到别的窗口。
                </p>
              </Reveal>
              <FeaturesBento />
            </Container>
          </section>

          {/* Fit */}
          <section id="fit" className="py-24 sm:py-28">
            <Container className="grid items-start gap-12 lg:grid-cols-[0.8fr_1.2fr] lg:gap-16">
              <Reveal>
                <Kicker>适用情况</Kicker>
                <h2 className="text-[clamp(2rem,3.8vw,2.7rem)] font-semibold leading-[1.15] tracking-[-0.04em] text-white">
                  它适合谁，
                  <br />
                  不适合谁。
                </h2>
                <p className="mt-4 text-[16px] leading-[1.8] text-muted">
                  项目还在 0.2.0 候选阶段，边界比较明确。下面这些情况供你判断。
                </p>
                <p className="mt-6 max-w-[430px] border-t border-line pt-4 text-[12.5px] leading-relaxed text-dim">
                  外部引擎、模型与 System One 服务按各自条款使用；OpenCode Go、HTTP 模型和 System One 调用会消耗对应账号额度或配额。
                </p>
              </Reveal>
              <div className="grid gap-4 sm:grid-cols-2">
                <Reveal>
                  <SpotlightCard className="h-full p-6">
                    <h3 className="mb-4 flex items-center gap-2 text-[15.5px] font-semibold text-white">
                      <i className="size-2 rounded-full bg-mint shadow-[0_0_0_3px_rgba(99,230,196,0.15)]" />
                      可能适合
                    </h3>
                    <ul className="grid gap-2.5 text-[13.5px] leading-relaxed text-ink-2">
                      {[
                        '同时维护多个有关联的仓库，需要协调员判断哪些仓库参与、先后顺序和跨仓契约。',
                        '任务很多，需要快速的类型分诊、优先级排序、风险判断和下一步分发建议。',
                        '需要多 Agent 在各自隔离 worktree 并行执行，并且能保留交付记录和人工验收门。',
                        '本机已经装了 PI、DSH、OpenCode，或有自己的 OpenAI 兼容服务，并愿意接入 System One 模型辅助决策。',
                      ].map((li) => (
                        <li key={li} className="relative pl-4 before:absolute before:left-0 before:top-[8px] before:size-[5px] before:rounded-full before:bg-mint/80">
                          {li}
                        </li>
                      ))}
                    </ul>
                  </SpotlightCard>
                </Reveal>
                <Reveal delay={0.06}>
                  <SpotlightCard className="h-full p-6">
                    <h3 className="mb-4 flex items-center gap-2 text-[15.5px] font-semibold text-ink-2">
                      <i className="size-2 rounded-full border border-line-strong" />
                      可能不适合
                    </h3>
                    <ul className="grid gap-2.5 text-[13.5px] leading-relaxed text-muted">
                      {[
                        '只在单仓库里改一个小文件，不需要多项目协作、分发、契约或验收门。',
                        '只想要网页聊天工具或移动端 App（项目不做移动端）。',
                        '希望安装后无需配置模型、外部 CLI 或 System One 服务就能完成所有工作。',
                        '希望 Agent 自动合并、推送和发布，不需要人工确认。',
                        '需要正式版的稳定承诺。当前是候选版，安装包默认未签名。',
                      ].map((li) => (
                        <li key={li} className="relative pl-4 before:absolute before:left-0 before:top-[8px] before:size-[5px] before:rounded-full before:bg-dim">
                          {li}
                        </li>
                      ))}
                    </ul>
                  </SpotlightCard>
                </Reveal>
              </div>
            </Container>
          </section>

          {/* Quick start */}
          <section id="start" className="border-t border-line bg-bg-2 py-24 sm:py-28">
            <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(720px_420px_at_88%_80%,rgba(99,230,196,0.06),transparent_66%)]" />
            <Container className="relative grid items-center gap-12 lg:grid-cols-2 lg:gap-16">
              <Reveal>
                <Kicker>开始使用</Kicker>
                <h2 className="text-[clamp(2rem,3.8vw,2.75rem)] font-semibold leading-[1.15] tracking-[-0.04em] text-white">
                  下载就能用，
                  <br />
                  也可以从源码跑起来。
                </h2>
                <p className="mt-4 text-[16px] leading-[1.8] text-muted">
                  便携版解压到可写目录，双击 <code className="rounded border border-line bg-white/[0.05] px-1.5 py-0.5 font-mono text-[0.85em] text-ink">Matrix Agent.exe</code>。需要 WebView2 Runtime 和本机 Git；Node 与 <code className="rounded border border-line bg-white/[0.05] px-1.5 py-0.5 font-mono text-[0.85em] text-ink">matrix</code> CLI 已随包内置。
                </p>
                <div className="mt-7 flex flex-wrap gap-3">
                  <Button asChild size="lg" className="shimmer-btn">
                    <a href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">
                      下载 Windows 版
                      <Download className="size-4" />
                    </a>
                  </Button>
                  <Button asChild size="lg" variant="outline">
                    <a href="https://github.com/h995466039/Matrix-Agent" target="_blank" rel="noreferrer">
                      查看源码
                    </a>
                  </Button>
                </div>
                <div className="mt-6 flex flex-wrap gap-x-4 gap-y-2 border-t border-line pt-4 text-[12.5px] text-muted">
                  {[
                    ['用户指南', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/STUDIO_RELEASE.zh-CN.md'],
                    ['供应商与模型', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/STUDIO_QUICKSTART.zh-CN.md'],
                    ['matrix CLI', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/STUDIO_CLI.zh-CN.md'],
                    ['桌面版打包', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/DESKTOP_BUILD.md'],
                    ['README', 'https://github.com/h995466039/Matrix-Agent/blob/main/README.md'],
                  ].map(([label, href]) => (
                    <a key={label} href={href} target="_blank" rel="noreferrer" className="border-b border-line-strong pb-px transition-colors hover:border-mint hover:text-mint">
                      {label}
                    </a>
                  ))}
                </div>
              </Reveal>
              <Reveal delay={0.08} className="grid gap-3.5">
                <CodeBlock
                  id="cmd-source"
                  label="从源码运行"
                  lines={[
                    <span key="c" className="text-dim"># Node.js &gt;= 24.9.0，支持 git worktree</span>,
                    'npm install',
                    'npm run setup',
                    <span key="s">npm start <span className="text-dim">      # http://127.0.0.1:4080</span></span>,
                  ]}
                />
                <CodeBlock
                  id="cmd-build"
                  label="打包桌面版"
                  lines={[
                    <span key="c" className="text-dim"># 需要稳定版 Rust 与 WebView2</span>,
                    <span key="p">npm run desktop:portable <span className="text-dim">  # 便携 ZIP</span></span>,
                    <span key="b">npm run desktop:build <span className="text-dim">     # NSIS 安装包</span></span>,
                    'node bin/matrix.mjs --help',
                  ]}
                />
              </Reveal>
            </Container>

            <Container className="relative mt-20 border-t border-line pt-14 text-center">
              <Reveal>
                <h2 className="text-[clamp(1.8rem,3.4vw,2.5rem)] font-semibold tracking-[-0.035em] text-white">
                  想看代码或直接试用，都行。
                </h2>
                <p className="mx-auto mt-3 max-w-[560px] text-[15px] leading-[1.8] text-muted">
                  源码、测试、打包脚本和设计文档都在仓库里。0.2.0 候选版欢迎拿真实仓库试用，遇到问题可以直接提 Issue。
                </p>
                <div className="mt-6 flex flex-wrap justify-center gap-3">
                  <Button asChild size="lg" className="shimmer-btn">
                    <a href="https://github.com/h995466039/Matrix-Agent" target="_blank" rel="noreferrer">打开 GitHub 仓库</a>
                  </Button>
                  <Button asChild size="lg" variant="outline">
                    <a href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">下载 Windows 版</a>
                  </Button>
                </div>
              </Reveal>
            </Container>
          </section>
        </main>

        <footer className="border-t border-line py-8">
          <Container className="flex flex-wrap items-center gap-x-6 gap-y-3 text-[12.5px] text-dim">
            <span className="inline-flex items-center gap-2 text-ink-2">
              <img src="/assets/mark.svg" width={22} height={22} alt="" />
              <b className="text-white">Matrix Agent</b> · 0.2.0 候选版
            </span>
            <span className="min-w-[240px] flex-1">本地运行 · 源码公开 · 外部引擎与模型自备 · 安装包默认未签名</span>
            <div className="flex flex-col items-start gap-2 sm:items-end">
              <div className="flex flex-wrap gap-4">
                <a className="hover:text-ink" href="https://github.com/h995466039/Matrix-Agent" target="_blank" rel="noreferrer">GitHub</a>
                <a className="hover:text-ink" href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">Releases</a>
                <a className="hover:text-ink" href="https://github.com/h995466039/Matrix-Agent/blob/main/README.md" target="_blank" rel="noreferrer">README</a>
                <a className="hover:text-ink" href="#top">回到顶部 ↑</a>
              </div>
              <span className="font-mono text-[10.5px] text-dim">Built with React · Tailwind CSS · Radix UI · Motion · Lucide · shadcn / Aceternity / Magic UI patterns (MIT)</span>
            </div>
          </Container>
        </footer>

        {/* Demo video dialog */}
        <Dialog open={demoOpen} onOpenChange={setDemoOpen}>
          <DialogContent>
            <div className="p-4 sm:p-5">
              <div className="pr-10">
                <DialogTitle>16 秒操作演示</DialogTitle>
                <DialogDescription className="mt-1">
                  从新会话到 Agents 引擎目录，再到模型、会话权限、供应商与 Bots 配置。使用隔离的演示数据。
                </DialogDescription>
              </div>
              <video
                className="mt-4 block w-full rounded-xl border border-line bg-[#0b1213]"
                controls
                autoPlay
                muted
                playsInline
                poster="/assets/demo-poster.webp"
                src="/assets/demo.webm"
              />
            </div>
          </DialogContent>
        </Dialog>

        {/* Lightbox dialog */}
        <Dialog open={!!shot} onOpenChange={(open) => !open && setShot(null)}>
          <DialogContent>
            {shot ? (
              <div className="p-4 sm:p-5">
                <div className="pr-10">
                  <DialogTitle>{shot.title}</DialogTitle>
                  <DialogDescription className="mt-1">{shot.caption}</DialogDescription>
                </div>
                <img
                  className="mt-4 block max-h-[72vh] w-full rounded-xl border border-line bg-[#0b1213] object-contain"
                  src={shot.src}
                  alt={shot.title}
                />
              </div>
            ) : null}
          </DialogContent>
        </Dialog>
      </div>
    </MotionConfig>
  )
}
