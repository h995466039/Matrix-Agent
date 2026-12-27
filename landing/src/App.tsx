import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { AnimatePresence, motion, useScroll, useTransform } from 'motion/react'
import {
  ArrowRight,
  ArrowUpRight,
  Boxes,
  Check,
  Clock,
  Copy,
  Download,
  FileCode2,
  Layers,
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
import { Marquee } from './components/ui/marquee'
import { SpotlightCard } from './components/ui/spotlight-card'
import { cn } from './lib/utils'

const NAV = [
  { href: '#scheme', label: '方案' },
  { href: '#system-one', label: 'System One' },
  { href: '#workbench', label: '工作台' },
  { href: '#tools', label: '工具' },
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

const HERO_LINKS = [
  { href: '#scheme', title: '多项目协作空间', sub: '成员仓库 · worktree · 契约' },
  { href: '#system-one', title: 'System One', sub: '辅助判断 · 选仓 · 分发' },
  { href: '#workbench', title: '工作台界面', sub: '真实录屏与页面截图' },
  { href: '#workflow', title: '执行与交付', sub: '任务板 · 联合测试 · 签收' },
]

type Shot = {
  id: string
  title: string
  tag: string
  desc: string
  src: string
}

const SHOTS: Shot[] = [
  {
    id: 'agents',
    title: 'Agents 引擎目录',
    tag: 'ENGINE CATALOG',
    desc: '统一探测 PI、DeepSeek Harness、OpenCode、Claude Code、Codex、Gemini CLI 与自定义 CLI 的状态和可用能力。',
    src: 'assets/screenshots/agents.webp',
  },
  {
    id: 'models',
    title: '模型与供应商',
    tag: 'MODELS',
    desc: 'OpenAI Chat Completions / Responses 双协议、本机 OpenCode Go；上下文、视觉、推理强度与来源集中在一页。',
    src: 'assets/screenshots/models.webp',
  },
  {
    id: 'permissions',
    title: '会话权限与审批',
    tag: 'PERMISSIONS',
    desc: '四档会话权限与全局默认分离：询问批准、接受编辑、替我批准、完全访问；调用写入脱敏审计。',
    src: 'assets/screenshots/permissions.webp',
  },
  {
    id: 'orchestration',
    title: '编排与自动化',
    tag: 'ORCHESTRATION',
    desc: '输入目标，先预演计划，再由受控调度器派发；自定义 RRULE、真实预检与失败重试。',
    src: 'assets/screenshots/orchestration.webp',
  },
  {
    id: 'bots',
    title: 'Bots 与角色',
    tag: 'BOTS',
    desc: 'Bot 绑定默认模型、工具、模板和运行策略，待处理请求集中管理。',
    src: 'assets/screenshots/bots.webp',
  },
  {
    id: 'library',
    title: '技能、MCP 与插件',
    tag: 'EXTENSIONS',
    desc: '管理技能、MCP 服务器连接和本地声明式插件，不下载执行远程代码。',
    src: 'assets/screenshots/library.webp',
  },
]

function GithubIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <path d="M12 .5a11.5 11.5 0 0 0-3.6 22.4c.6.1.8-.2.8-.6v-2c-3.3.7-4-1.4-4-1.4-.6-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .4.2.7.8.6A11.5 11.5 0 0 0 12 .5Z" />
    </svg>
  )
}

function Particles({ count = 18 }: { count?: number }) {
  const colors = ['#6b90ff', '#5bd7ff', '#ffc46b', '#6fe6d0', '#a99bff']
  return (
    <div className="particles" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <span
          key={i}
          className="particle"
          style={
            {
              '--px': `${(i * 37 + 11) % 100}%`,
              '--ps': `${2 + (i % 3)}px`,
              '--pd': `${9 + ((i * 1.7) % 9)}s`,
              '--pdelay': `-${(i * 1.37) % 12}s`,
              '--pdx': `${((i % 5) - 2) * 26}px`,
              '--pc': colors[i % colors.length],
            } as CSSProperties
          }
        />
      ))}
    </div>
  )
}

function Container({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('mx-auto w-[min(1180px,calc(100%-40px))] sm:w-[min(1180px,calc(100%-56px))]', className)}>{children}</div>
}

function Reveal({
  children,
  className,
  delay = 0,
  y = 30,
  x = 0,
  scale = 0.985,
}: {
  children: ReactNode
  className?: string
  delay?: number
  y?: number
  x?: number
  scale?: number
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y, x, scale }}
      whileInView={{ opacity: 1, y: 0, x: 0, scale: 1 }}
      viewport={{ once: true, amount: 0.06 }}
      transition={{ duration: 0.75, delay, ease: [0.22, 1, 0.36, 1] }}
      className={className}
    >
      {children}
    </motion.div>
  )
}

function Kicker({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p className={cn('flex items-center gap-2.5 font-mono text-[11px] uppercase tracking-[0.12em]', className)}>
      <motion.span
        className="h-px w-7 shrink-0 origin-left bg-current"
        initial={{ scaleX: 0, opacity: 0 }}
        whileInView={{ scaleX: 1, opacity: 0.85 }}
        viewport={{ once: true, amount: 1 }}
        transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
        aria-hidden="true"
      />
      {children}
    </p>
  )
}

function SectionTitle({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <h2 className={cn('font-display text-[clamp(2rem,4vw,3.2rem)] font-bold leading-[1.12] tracking-[-0.03em] text-white', className)}>
      {children}
    </h2>
  )
}

function Tag({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 rounded-full border border-blue-light/25 bg-blue/10 px-2.5 py-1 font-mono text-[9.5px] font-medium uppercase tracking-[0.09em] text-blue-light', className)}>
      {children}
    </span>
  )
}

function CategoryHead({ tag, title, desc }: { tag: string; title: string; desc: string }) {
  return (
    <div className="mb-7">
      <Kicker className="text-gold/90">{tag}</Kicker>
      <h3 className="mt-2 font-display text-[clamp(1.35rem,2.2vw,1.75rem)] font-semibold tracking-[-0.02em] text-white">{title}</h3>
      <p className="mt-1.5 max-w-[680px] text-[14px] leading-relaxed text-muted">{desc}</p>
    </div>
  )
}

function WindowBar({ title, right }: { title: string; right?: string }) {
  return (
    <div className="flex h-10 items-center gap-2.5 border-b border-white/8 bg-[#080d18] px-3.5">
      <span className="flex gap-1.5">
        <i className="size-2.5 rounded-full bg-[#ff6b5b]" />
        <i className="size-2.5 rounded-full bg-[#ffc46b]" />
        <i className="size-2.5 rounded-full bg-[#4fdc9b]" />
      </span>
      <span className="text-[12px] font-medium text-white/80">{title}</span>
      {right ? (
        <span className="ml-auto rounded-full border border-white/10 px-2.5 py-0.5 font-mono text-[10px] text-white/45">
          {right}
        </span>
      ) : null}
    </div>
  )
}

function CodeBlock({ id, lines, label }: { id: string; lines: ReactNode[]; label: string }) {
  const [copied, setCopied] = useState(false)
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
    <div className="overflow-hidden rounded-2xl border border-white/8 bg-[#080d18]">
      <div className="flex items-center justify-between border-b border-white/8 px-4 py-2.5 font-mono text-[11.5px] text-white/45">
        <span>{label}</span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[10.5px] text-white/75 transition-colors hover:bg-white/10"
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre id={id} className="overflow-x-auto p-4 font-mono text-[12px] leading-[1.9] text-[#cdd8f3]">
        {lines.map((line, i) => (
          <div key={i}>{line}</div>
        ))}
      </pre>
    </div>
  )
}

function DemoVideo({ className }: { className?: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const video = ref.current
    if (!video) return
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
      className={cn('block aspect-[16/10] w-full bg-white object-cover object-left-top', className)}
      autoPlay
      muted
      loop
      playsInline
      preload="metadata"
      poster="assets/demo-poster.webp"
      aria-label="Matrix Agent 操作演示"
    >
      <source src="assets/demo.webm" type="video/webm" />
    </video>
  )
}

const SECTION_IDS = ['scheme', 'system-one', 'workbench', 'workflow', 'tools', 'fit', 'start']

function Navbar({ onPlayDemo }: { onPlayDemo: () => void }) {
  const [open, setOpen] = useState(false)
  const [scrolled, setScrolled] = useState(false)
  const [active, setActive] = useState('')
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])
  useEffect(() => {
    let frame = 0
    const update = () => {
      frame = 0
      const pos = window.scrollY + 150
      let current = ''
      for (const id of SECTION_IDS) {
        const el = document.getElementById(id)
        if (el && el.getBoundingClientRect().top + window.scrollY <= pos) current = id
      }
      setActive((prev) => (prev === current ? prev : current))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    update()
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [])
  return (
    <header
      className={cn(
        'fixed inset-x-0 top-0 z-50 transition-all duration-300',
        scrolled ? 'border-b border-white/8 bg-[#080b14]/92 shadow-[0_18px_50px_-30px_rgba(0,0,0,0.9)] backdrop-blur-md' : 'border-b border-transparent bg-transparent',
      )}
    >
      <Container className="flex h-[68px] items-center gap-6">
        <a href="#top" className="flex items-center gap-2.5">
          <img src="assets/mark.svg" width={34} height={34} alt="" className="drop-shadow-[0_0_10px_rgba(91,160,255,0.35)]" />
          <span className="font-display text-[18px] font-bold tracking-[-0.02em] text-white">Matrix Agent</span>
        </a>
        <nav className="ml-auto hidden items-center gap-7 text-[14px] text-white/75 lg:flex" aria-label="主导航">
          {NAV.map((item) => (
            <a
              key={item.href}
              href={item.href}
              data-active={active === item.href.slice(1)}
              className="nav-link transition-colors hover:text-white"
            >
              {item.label}
            </a>
          ))}
          <a
            href="https://github.com/h995466039/Matrix-Agent/blob/main/README.md"
            target="_blank"
            rel="noreferrer"
            className="nav-link transition-colors hover:text-white"
          >
            文档
          </a>
        </nav>
        <div className="ml-auto flex items-center gap-2.5 lg:ml-2">
          <a
            href="https://github.com/h995466039/Matrix-Agent"
            target="_blank"
            rel="noreferrer"
            aria-label="GitHub 仓库"
            className="hidden size-9 place-items-center rounded-full border border-white/12 bg-white/[0.04] text-white/75 transition-colors hover:border-white/30 hover:text-white sm:grid"
          >
            <GithubIcon className="size-4" />
          </a>
          <Button asChild size="sm" className="shimmer-btn hidden sm:inline-flex">
            <a href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">
              下载 Windows 版
            </a>
          </Button>
          <button
            type="button"
            aria-label="打开导航"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="grid size-9 place-items-center rounded-full border border-white/12 bg-white/[0.04] text-white transition-colors hover:border-white/30 lg:hidden"
          >
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={open ? 'close' : 'menu'}
                initial={{ rotate: -90, opacity: 0, scale: 0.5 }}
                animate={{ rotate: 0, opacity: 1, scale: 1 }}
                exit={{ rotate: 90, opacity: 0, scale: 0.5 }}
                transition={{ duration: 0.18, ease: 'easeOut' }}
                className="grid place-items-center"
              >
                {open ? <X className="size-4" /> : <Menu className="size-4" />}
              </motion.span>
            </AnimatePresence>
          </button>
        </div>
      </Container>
      <AnimatePresence>
        {open ? (
          <motion.div
            key="mobile-menu"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.34, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden lg:hidden"
          >
            <div className="border-t border-white/8 bg-[#080b14]/97">
              <Container className="grid gap-1 py-3 text-sm text-white/80">
                {NAV.map((item, i) => (
                  <motion.a
                    key={item.href}
                    href={item.href}
                    onClick={() => setOpen(false)}
                    initial={{ opacity: 0, x: -14 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ duration: 0.3, delay: 0.05 + i * 0.035, ease: [0.22, 1, 0.36, 1] }}
                    data-active={active === item.href.slice(1)}
                    className="rounded-lg px-3 py-2.5 transition-colors hover:bg-white/[0.06] data-[active=true]:bg-blue/15 data-[active=true]:text-white"
                  >
                    {item.label}
                  </motion.a>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    onPlayDemo()
                  }}
                  className="rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-white/[0.06]"
                >
                  播放 16 秒演示
                </button>
                <a
                  href="https://github.com/h995466039/Matrix-Agent/releases"
                  target="_blank"
                  rel="noreferrer"
                  className="mt-1 rounded-full bg-blue px-3 py-2.5 text-center font-semibold text-white transition-colors hover:bg-[#628cff]"
                >
                  下载 Windows 版
                </a>
              </Container>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </header>
  )
}

function SystemOneConsole() {
  const rows = [
    { type: 'choice', name: 'next_action', q: '下一步该做什么？', answer: 'dispatch_analysis', score: '0.84', w: '84%', bar: 'bg-blue-light', tag: 'border-blue-light/35 bg-blue/15 text-blue-light' },
    { type: 'choice', name: 'repos', q: '哪些仓库先参与分析？', answer: 'matrix-relay · docs-site', score: '0.88', w: '88%', bar: 'bg-gold', tag: 'border-gold/35 bg-gold/10 text-gold' },
    { type: 'score', name: 'risk', q: '这次改动的风险等级', answer: '中风险', score: '0.72', w: '72%', bar: 'bg-indigo', tag: 'border-indigo/45 bg-indigo/15 text-[#b4a8ff]' },
    { type: 'noul', name: 'needs_human', q: '需要人工确认后再继续？', answer: '0.18 · 低', score: '', w: '18%', bar: 'bg-mint', tag: 'border-mint/35 bg-mint/10 text-mint' },
  ]
  return (
    <div
      className="beam systemone-content-glow overflow-hidden rounded-2xl border border-white/10 bg-[#0b1222]/95"
      style={{ ['--beam-color' as string]: '#4f7cff', ['--beam-color-2' as string]: '#6fe6d0', ['--beam-duration' as string]: '9s' }}
    >
      <div className="flex items-center justify-between border-b border-white/8 bg-white/[0.025] px-4 py-3.5">
        <span className="inline-flex items-center gap-2 font-mono text-[10px] tracking-[0.12em] text-blue-light">
          <i className="size-1.5 rounded-full bg-blue-light pulse-soft" />
          SYSTEM ONE ADVISOR
        </span>
        <code className="border-0 bg-transparent p-0 font-mono text-[11px] text-white/40">jev-latest</code>
      </div>
      <div className="flex items-baseline gap-2.5 border-b border-white/8 px-4 py-3">
        <span className="font-mono text-[9.5px] tracking-[0.1em] text-white/30">STATE</span>
        <code className="min-w-0 border-0 bg-transparent p-0 font-mono text-[11px] leading-relaxed text-white/50 sm:truncate">space: matrix-relay · 3 repos · task: 修复 slugify 边界</code>
      </div>
      <div className="grid gap-2.5 px-4 py-4">
        {rows.map((row, i) => (
          <motion.div
            key={row.name}
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, amount: 0.35 }}
            transition={{ duration: 0.55, delay: 0.08 * i, ease: [0.22, 1, 0.36, 1] }}
            className="rounded-xl border border-white/8 bg-white/[0.03] px-3 py-3"
          >
            <div className="grid grid-cols-[52px_minmax(0,1fr)] items-center gap-x-3 gap-y-2 sm:grid-cols-[52px_minmax(0,1fr)_auto]">
              <span className={cn('rounded-md border py-1 text-center font-mono text-[9.5px]', row.tag)}>{row.type}</span>
              <div className="min-w-0">
                <b className="block font-mono text-[11.5px] font-medium text-white/90">{row.name}</b>
                <small className="mt-0.5 block text-[10.5px] text-white/40">{row.q}</small>
              </div>
              <div className="col-start-2 text-left sm:col-start-auto sm:text-right">
                <span className="whitespace-normal text-[12px] text-white/80 sm:whitespace-nowrap">{row.answer}</span>
                {row.score ? <em className="ml-1.5 font-mono text-[10.5px] not-italic text-blue-light">{row.score}</em> : null}
              </div>
            </div>
            <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-white/[0.08]">
              <motion.div
                className={cn('h-full rounded-full', row.bar)}
                initial={{ width: 0 }}
                whileInView={{ width: row.w }}
                viewport={{ once: true, amount: 0.5 }}
                transition={{ duration: 1.1, ease: [0.22, 1, 0.36, 1], delay: 0.2 + 0.08 * i }}
              />
            </div>
          </motion.div>
        ))}
      </div>
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, amount: 0.4 }}
        transition={{ duration: 0.55, delay: 0.42, ease: [0.22, 1, 0.36, 1] }}
        className="flex items-start gap-2.5 border-t border-white/8 bg-blue/[0.09] px-4 py-3.5"
      >
        <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-blue text-white">
          <Check className="size-3" strokeWidth={2.5} />
        </span>
        <div>
          <b className="block text-[12.5px] text-white">协调员据此分发</b>
          <small className="mt-0.5 block text-[11.5px] leading-relaxed text-white/55">
            先向 matrix-relay 与 docs-site 派发只读分析；risk = 中风险，无需升级人工；分析和计划回报后再决定契约与写步骤。
          </small>
        </div>
      </motion.div>
    </div>
  )
}

function SpacePreview() {
  return (
    <div className="relative flex min-h-[280px] flex-col justify-center overflow-hidden border-b border-white/8 bg-[linear-gradient(160deg,#0c1a3a_0%,#0a1124_55%,#070b16_100%)] sm:min-h-[300px]">
      <svg className="absolute inset-0 h-full w-full opacity-70" viewBox="0 0 600 300" fill="none" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <defs>
          <linearGradient id="hv-blue" x1="0" y1="0" x2="1" y2="1">
            <stop stopColor="#4f7cff" stopOpacity="0.75" />
            <stop offset="1" stopColor="#4f7cff" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="hv-gold" x1="1" y1="0" x2="0" y2="1">
            <stop stopColor="#ffc46b" stopOpacity="0.65" />
            <stop offset="1" stopColor="#ffc46b" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path className="space-path" d="M-20 250 C 120 190, 170 110, 300 120 S 470 220, 620 150" stroke="url(#hv-blue)" strokeWidth="1.5" />
        <path className="space-path" style={{ animationDuration: '7s', animationDirection: 'reverse' }} d="M-10 90 C 130 140, 200 50, 320 88 S 480 60, 610 110" stroke="url(#hv-gold)" strokeWidth="1.2" />
        <path className="space-path" style={{ animationDuration: '9s' }} d="M60 300 C 140 210, 250 230, 310 180 S 430 80, 560 50" stroke="url(#hv-blue)" strokeWidth="1" opacity="0.6" />
        <circle cx="300" cy="130" r="86" stroke="#4f7cff" strokeOpacity="0.25" />
        <circle cx="300" cy="130" r="56" stroke="#6b90ff" strokeOpacity="0.35" />
      </svg>
      <div className="dot-grid absolute inset-0 opacity-40" aria-hidden="true" />
      <div className="relative flex flex-col items-center justify-center gap-4 px-5 py-8 sm:gap-5 sm:px-6">
        <div className="flex flex-wrap items-center justify-center gap-2">
          {['matrix-relay', 'docs-site', 'api-gateway'].map((repo, i) => (
            <span key={repo} className={cn('rounded-lg border border-white/12 bg-[#0a101e]/85 px-3 py-1.5 font-mono text-[11px] text-white/80 shadow-lg preview-float', i === 1 && 'preview-float-delay-1', i === 2 && 'preview-float-delay-2')}>
              {repo}
            </span>
          ))}
        </div>
        <div className="flex flex-col items-center">
          <span className="h-5 w-px bg-gradient-to-b from-white/25 to-blue-light/70" />
          <div className="preview-core rounded-2xl border border-blue-light/35 bg-[#101a33]/85 px-5 py-3 text-center">
            <span className="block font-mono text-[9.5px] uppercase tracking-[0.14em] text-blue-light">COLLABORATION SPACE</span>
            <b className="mt-1 block font-display text-[15px] font-semibold text-white">同一个任务上下文 · 3 个成员仓库</b>
          </div>
          <span className="h-5 w-px bg-gradient-to-b from-blue-light/60 to-transparent" />
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {['成员权限校验', '独立 worktree × 2', '契约 v2 已冻结', '联合测试 passed'].map((chip, i) => (
            <span
              key={chip}
              className={cn(
                'rounded-full border px-3 py-1 font-mono text-[10.5px] preview-float',
                i % 2 === 0 ? 'preview-float-delay-1' : 'preview-float-delay-2',
                i === 2 ? 'border-gold/30 bg-gold/10 text-gold' : 'border-blue-light/25 bg-blue/[0.12] text-blue-light',
              )}
            >
              {chip}
            </span>
          ))}
        </div>
      </div>
    </div>
  )
}

function DispatchPreview() {
  const steps = [
    ['Run', '协作运行', 'bg-blue-light'],
    ['Task', '任务板', 'bg-cyan'],
    ['Dispatch', '派发', 'bg-gold'],
    ['Worker', '隔离执行', 'bg-mint'],
    ['Gate', '验收门', 'bg-indigo'],
  ]
  return (
    <div className="relative flex min-h-[280px] flex-col justify-center overflow-hidden border-b border-white/8 bg-[linear-gradient(200deg,#0a1730_0%,#0a1020_55%,#080b15_100%)] sm:min-h-[300px]">
      <div className="line-grid absolute inset-0 opacity-60" aria-hidden="true" />
      <div className="relative flex flex-col justify-center gap-5 px-3 py-7 sm:gap-6 sm:px-8">
        <div className="grid grid-cols-5 gap-0.5 sm:flex sm:items-center sm:justify-between sm:gap-1">
          {steps.map(([name, sub, dot], i) => (
            <div key={name} className="flex min-w-0 flex-1 items-center gap-0.5 sm:gap-1">
              <div
                className="dispatch-step flex min-w-0 flex-1 flex-col items-center gap-1 rounded-xl border border-white/10 bg-[#0b1222]/85 px-0.5 py-2.5 text-center shadow-lg sm:gap-1.5 sm:px-2 sm:py-3"
                style={{ animationDelay: `${i * 0.55}s` }}
              >
                <i className={cn('size-2 rounded-full', dot)} />
                <b className="font-mono text-[9px] font-medium text-white/90 sm:text-[11px]">{name}</b>
                <span className="hidden text-[10px] text-white/40 sm:block">{sub}</span>
              </div>
              {i < steps.length - 1 ? <ArrowRight className="arrow-nudge hidden size-3.5 shrink-0 text-blue-light sm:block" style={{ animationDelay: `${i * 0.22}s` }} /> : null}
            </div>
          ))}
        </div>
        <div className="rounded-2xl border border-white/10 bg-[#080e1a]/85 p-2 sm:p-3.5">
          <div className="grid grid-cols-3 gap-1.5 sm:gap-2">
            {[
              { name: 'Atlas', role: '只读分析', wt: 'worktree/matrix-relay', color: 'bg-blue-light' },
              { name: 'Forge', role: '隔离写步骤', wt: 'worktree/docs-site', color: 'bg-gold' },
              { name: 'Gate', role: '契约与验收', wt: 'joint test', color: 'bg-mint' },
            ].map((agent) => (
              <div key={agent.name} className="preview-float min-w-0 rounded-xl border border-white/8 bg-white/[0.03] px-1 py-2.5 sm:px-2.5" style={{ animationDelay: `${-0.8 * ['Atlas', 'Forge', 'Gate'].indexOf(agent.name)}s` }}>
                <div className="flex items-center gap-1.5">
                  <i className={cn('size-1.5 rounded-full', agent.color)} />
                  <b className="text-[11.5px] font-semibold text-white">{agent.name}</b>
                </div>
                <p className="mt-1 text-[10px] text-white/45">{agent.role}</p>
                <span className="mt-1.5 block font-mono text-[8.5px] leading-snug text-blue-light/75">
                  {agent.wt.includes('/') ? (
                    <>
                      <span className="block">{agent.wt.split('/')[0]}/</span>
                      <span className="block">{agent.wt.split('/')[1]}</span>
                    </>
                  ) : (
                    <span className="block">{agent.wt}</span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function SchemeCard({
  preview,
  tag,
  title,
  desc,
  points,
  delay = 0,
}: {
  preview: ReactNode
  tag: string
  title: string
  desc: string
  points: string[]
  delay?: number
}) {
  return (
    <Reveal delay={delay} y={34} scale={0.97}>
      <SpotlightCard className="card-lift h-full overflow-hidden p-0">
        {preview}
        <div className="p-6 sm:p-7">
          <Tag>{tag}</Tag>
          <h3 className="mt-3.5 font-display text-[22px] font-semibold tracking-[-0.02em] text-white">{title}</h3>
          <p className="mt-2.5 text-[14px] leading-[1.75] text-muted">{desc}</p>
          <ul className="mt-4 grid gap-1.5 text-[12.5px] leading-relaxed text-white/60">
            {points.map((p) => (
              <li key={p} className="flex items-start gap-2">
                <span className="mt-[7px] size-1 shrink-0 rounded-full bg-blue-light" />
                {p}
              </li>
            ))}
          </ul>
        </div>
      </SpotlightCard>
    </Reveal>
  )
}

function SystemOneHighlight() {
  const artRef = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({ target: artRef, offset: ['start end', 'end start'] })
  const ribbonY = useTransform(scrollYProgress, [0, 1], ['-8%', '8%'])
  const ribbonScale = useTransform(scrollYProgress, [0, 1], [1.03, 1.1])
  return (
    <Reveal className="mt-12" y={36} scale={0.99}>
      <div className="overflow-hidden rounded-3xl border border-white/8 bg-[#0e1422]">
        <div ref={artRef} className="relative overflow-hidden border-b border-white/8 bg-[linear-gradient(150deg,#0b1734_0%,#0a1022_55%,#080b15_100%)]">
          <motion.div
            className="pointer-events-none absolute inset-x-0 -bottom-[14%] -top-[14%]"
            style={{ y: ribbonY, scale: ribbonScale }}
            aria-hidden="true"
          >
            <div className="systemone-bg" style={{ backgroundImage: 'url(assets/ribbon-art.webp)' }} />
          </motion.div>
          <div className="line-grid pointer-events-none absolute inset-0 opacity-50" aria-hidden="true" />
          <div className="pointer-events-none absolute -left-24 top-0 size-[360px] rounded-full bg-blue/20 blur-3xl" aria-hidden="true" />
          <Particles count={14} />
          <div className="relative z-10 grid items-center gap-8 p-6 sm:p-9 lg:grid-cols-[0.88fr_1.12fr] lg:gap-12">
            <div>
              <span className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-gold/90">SYSTEM ONE ADVISOR</span>
              <h3 className="mt-3 font-display text-[clamp(1.5rem,2.5vw,2.15rem)] font-bold leading-[1.2] tracking-[-0.025em] text-white">
                先判断，再分发。
                <br />
                给协调员一层<span className="grad-text">结构化判断</span>。
              </h3>
              <p className="mt-4 text-[14.5px] leading-[1.8] text-white/60">
                协调员要频繁判断任务类型、优先级、参与仓库、风险高低、是否升级人工。把空间、任务、仓库和近期状态作为 state 交给 TypeSafe Jev 这类 System One 模型，choice / score / noul 直接返回类型化答案、概率和置信度。
              </p>
              <div className="mt-5 flex flex-wrap gap-2">
                {['choice · 选择', 'score · 评分', 'noul · 概率判断'].map((x) => (
                  <span key={x} className="rounded-full border border-white/10 bg-white/[0.04] px-3 py-1 font-mono text-[10.5px] text-white/65">
                    {x}
                  </span>
                ))}
              </div>
            </div>
            <SystemOneConsole />
          </div>
        </div>
        <div className="p-6 sm:p-8">
          <div className="flex flex-wrap items-center gap-3">
            <Tag>DECISION LAYER</Tag>
            <h3 className="font-display text-[22px] font-semibold tracking-[-0.02em] text-white sm:text-[25px]">
              System One 辅助决策与分发
            </h3>
          </div>
          <p className="mt-3 max-w-[820px] text-[14px] leading-[1.8] text-muted">
            不是让 System One 写代码，也不是把判断交给一段自由文本。它只做原子判断，由协调员组合成计划、任务与派发；结果附带模型、概率和置信度并写入协调记录，低于阈值或涉及高风险时交回规则或人工。
          </p>
          <div className="mt-6 grid grid-cols-1 gap-5 border-t border-white/8 pt-6 sm:grid-cols-3">
            {[
              ['任务分诊', '判断任务类型、优先级与是否需要拆解，决定先做只读分析、建计划还是先澄清。'],
              ['选仓与排序', '建议哪些成员仓库先参与分析、先推进哪个任务，不确定时回落为全部仓库评估。'],
              ['分发与升级', '给出下一步动作：派发只读分析 / 制定计划 / 澄清 / 转人工；低置信度交回规则或人工。'],
            ].map(([title, text], i) => (
              <motion.div
                key={title}
                initial={{ opacity: 0, y: 18 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, amount: 0.4 }}
                transition={{ duration: 0.55, delay: 0.1 + i * 0.09, ease: [0.22, 1, 0.36, 1] }}
              >
                <p className="flex items-center gap-2 font-display text-[15px] font-semibold text-white">
                  <span className="size-1.5 rounded-full bg-blue-light" />
                  {title}
                </p>
                <p className="mt-2 text-[12.5px] leading-[1.75] text-muted">{text}</p>
              </motion.div>
            ))}
          </div>
        </div>
      </div>
    </Reveal>
  )
}

function WorkbenchSection({ onShot, onPlayDemo }: { onShot: (shot: Shot) => void; onPlayDemo: () => void }) {
  return (
    <section id="workbench" className="relative overflow-hidden py-24 sm:py-28">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(900px_520px_at_50%_0%,rgba(79,124,255,0.08),transparent_68%)]" aria-hidden="true" />
      <div className="section-orb-wrap" aria-hidden="true">
        <div className="glow-orb glow-orb-b -left-36 top-[18%]" />
        <div className="glow-orb glow-orb-a -right-36 top-[64%]" />
      </div>
      <Container className="relative">
        <Reveal className="max-w-[760px]">
          <Kicker className="text-blue-light">Interface</Kicker>
          <SectionTitle className="mt-2">真实界面与 16 秒演示</SectionTitle>
          <p className="mt-4 text-[15.5px] leading-[1.8] text-muted">
            录屏与截图都来自真实应用，使用隔离的演示数据。点任意截图可放大查看。
          </p>
        </Reveal>

        <Reveal className="mt-10" y={38}>
          <div
            className="beam grid overflow-hidden rounded-2xl border border-white/8 bg-panel lg:grid-cols-[0.72fr_1.28fr]"
            style={{ ['--beam-color' as string]: '#4f7cff', ['--beam-color-2' as string]: '#5bd7ff', ['--beam-duration' as string]: '11s' }}
          >
            <div className="flex flex-col justify-center p-7 sm:p-8">
              <Tag>16s DEMO</Tag>
              <h3 className="mt-4 font-display text-[24px] font-semibold tracking-[-0.02em] text-white">先看它跑起来。</h3>
              <p className="mt-3 text-[14px] leading-[1.8] text-muted">
                从新会话到 Agents 引擎目录，再到模型、会话权限、供应商与 Bots 配置。自动循环播放，也可以弹窗放大观看。
              </p>
              <div className="mt-6 flex flex-wrap gap-3">
                <Button size="sm" onClick={onPlayDemo}>
                  <Play className="size-3.5" />
                  放大播放
                </Button>
                <Button asChild size="sm" variant="outline">
                  <a href="#system-one">回到 System One</a>
                </Button>
              </div>
            </div>
            <div className="border-t border-white/8 lg:border-l lg:border-t-0">
              <WindowBar title="Matrix Agent · 操作演示" right="16s 循环 · 演示数据" />
              <DemoVideo />
            </div>
          </div>
        </Reveal>

        <div className="mt-8 grid grid-cols-1 gap-5 md:grid-cols-2">
          {SHOTS.map((shot, i) => (
            <Reveal key={shot.id} delay={(i % 2) * 0.09} y={34} scale={0.97}>
              <button
                type="button"
                onClick={() => onShot(shot)}
                className="group block h-full w-full cursor-zoom-in overflow-hidden rounded-2xl border border-white/8 bg-panel text-left transition-all duration-300 hover:border-blue-light/30 hover:shadow-[0_26px_60px_-32px_rgba(0,0,0,0.9),0_0_40px_-24px_rgba(79,124,255,0.5)]"
              >
                <div className="relative aspect-[16/10] overflow-hidden border-b border-white/8 bg-[#080d18]">
                  <img
                    src={shot.src}
                    width={1600}
                    height={1000}
                    alt={shot.title}
                    loading="lazy"
                    decoding="async"
                    className="h-full w-full object-cover object-left-top transition-transform duration-500 group-hover:scale-[1.025]"
                  />
                  <span className="absolute left-3 top-3 rounded-full border border-white/15 bg-[#070b14]/80 px-2.5 py-1 font-mono text-[9.5px] uppercase tracking-[0.08em] text-blue-light backdrop-blur-sm">
                    {shot.tag}
                  </span>
                </div>
                <div className="p-5 sm:p-6">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="font-display text-[19px] font-semibold tracking-[-0.02em] text-white">{shot.title}</h3>
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] text-blue-light opacity-70 transition-opacity group-hover:opacity-100">
                      放大 <ArrowUpRight className="size-3.5" />
                    </span>
                  </div>
                  <p className="mt-2 text-[13px] leading-[1.7] text-muted">{shot.desc}</p>
                </div>
              </button>
            </Reveal>
          ))}
        </div>
      </Container>
    </section>
  )
}

function ToolsSection() {
  const items = [
    {
      icon: ShieldCheck,
      tag: 'PERMISSIONS',
      title: '权限、审批与脱敏审计',
      text: '四档会话权限按会话设置；调用写入脱敏审计，Ctrl+I 跨会话待办审批；完全访问有明确提示。',
    },
    {
      icon: FileCode2,
      tag: 'EDITOR',
      title: 'Monaco 与外部 LSP',
      text: '接入本机语言服务器提供诊断、补全、悬停与跳转；测试面板识别 npm test、pytest、go test、cargo test，带 Node Inspector 调试。',
    },
    {
      icon: Terminal,
      tag: 'TERMINAL',
      title: '终端、浏览器与 SSH',
      text: '真实 PTY 终端和 xterm；内嵌 Edge/Chrome 浏览器支持多标签与 Console；SSH 工作台基于系统 OpenSSH，支持远程文件、worktree 和端口转发。',
    },
    {
      icon: Clock,
      tag: 'AUTOMATION',
      title: 'RRULE、预检与重试',
      text: '自定义 RRULE 按 IANA 时区处理夏令时；运行前真实执行预检，失败按固定退避重试；应用关闭期间不会触发。',
    },
    {
      icon: Layers,
      tag: 'EXTENSIONS',
      title: 'MCP、技能与 Orca 导入',
      text: '真实 MCP 客户端支持 stdio / HTTP、工具同步与调用、资源与提示词；插件市场只收本地声明式插件；支持只读导入 Orca 配置。',
    },
    {
      icon: Monitor,
      tag: 'DESKTOP',
      title: '桌面壳、CLI 与本地边界',
      text: 'Tauri 2 便携 ZIP / NSIS，内置 Node 与 matrix CLI；控制面只监听 127.0.0.1:4080，数据在本机 SQLite，外部密钥只用环境变量引用。',
    },
  ]
  return (
    <section id="tools" className="relative border-t border-white/8 bg-[#080b14] py-24 sm:py-28">
      <Container>
        <Reveal className="max-w-[760px]">
          <Kicker className="text-gold/90">Developer Experience</Kicker>
          <SectionTitle className="mt-2">干活要用的工具，也都在手边。</SectionTitle>
          <p className="mt-4 text-[15.5px] leading-[1.8] text-muted">
            协作空间、协调员和 Agent 会话需要的工具都在同一个桌面里，不用切到别的窗口。
          </p>
        </Reveal>
        <div className="mt-10 grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((item, i) => (
            <Reveal key={item.title} delay={(i % 3) * 0.08} y={30} scale={0.97}>
              <SpotlightCard className="card-lift flex h-full flex-col p-6">
                <div className="flex items-center justify-between">
                  <span className="grid size-10 place-items-center rounded-xl border border-white/10 bg-white/[0.04] text-blue-light">
                    <item.icon className="size-[19px]" />
                  </span>
                  <span className="font-mono text-[9.5px] uppercase tracking-[0.1em] text-white/35">{item.tag}</span>
                </div>
                <h3 className="mt-5 font-display text-[18.5px] font-semibold tracking-[-0.02em] text-white">{item.title}</h3>
                <p className="mt-2.5 text-[13.5px] leading-[1.78] text-muted">{item.text}</p>
              </SpotlightCard>
            </Reveal>
          ))}
        </div>
      </Container>
    </section>
  )
}

function WorkflowSection() {
  const steps = [
    ['任务进入协作空间', '任务带上目标、范围与成员仓库进入空间；协调员准备首轮分析与分工。'],
    ['System One 先做分诊', '判断任务类型、参与仓库、优先级、风险与是否升级人工，返回类型化答案、概率和置信度；低置信度交回规则或人工确认。'],
    ['排计划、定契约、分发', '协调员汇总只读分析，形成带步骤和跨仓契约的计划；确认后按仓库把步骤分派给对应 Agent 会话或新 worker，各自在隔离 worktree 执行。'],
    ['验证、交付、签收', '契约冻结，联合测试按提交准备快照并校验结果；交付把检查与公开记录固化成修订。门禁放行后由人签收，签收只冻结记录，不合并、不推送。'],
  ]
  return (
    <section id="workflow" className="relative border-t border-white/8 py-24 sm:py-28">
      <Container className="grid grid-cols-1 items-start gap-12 lg:grid-cols-[0.92fr_1.08fr] lg:gap-16">
        <Reveal>
          <Kicker className="text-blue-light">Delivery Flow</Kicker>
          <SectionTitle className="mt-2">
            从空间里的一个任务，
            <br />
            到可以签收的交付。
          </SectionTitle>
          <p className="mt-4 text-[15.5px] leading-[1.8] text-muted">
            System One 辅助判断，协调员编排计划与契约，多 Agent 在各自隔离 worktree 并行执行，最后用联合测试和门禁收口。
          </p>
          <ol className="relative mt-9 grid gap-7">
            <motion.span
              className="pointer-events-none absolute bottom-4 left-[17px] top-4 w-px origin-top bg-gradient-to-b from-blue-light via-indigo/40 to-transparent"
              initial={{ scaleY: 0 }}
              whileInView={{ scaleY: 1 }}
              viewport={{ once: true, amount: 0.2 }}
              transition={{ duration: 1.25, ease: [0.22, 1, 0.36, 1] }}
              aria-hidden="true"
            />
            {steps.map(([title, text], i) => (
              <motion.li
                key={title}
                initial={{ opacity: 0, x: -26 }}
                whileInView={{ opacity: 1, x: 0 }}
                viewport={{ once: true, amount: 0.5 }}
                transition={{ duration: 0.6, delay: i * 0.07, ease: [0.22, 1, 0.36, 1] }}
                className="relative grid grid-cols-[36px_1fr] items-start gap-4"
              >
                <span className={cn('relative z-10 grid size-9 place-items-center rounded-full border font-mono text-[11px] font-medium', i === 1 ? 'border-blue-light bg-blue text-white shadow-[0_0_24px_-4px_rgba(79,124,255,0.8)]' : 'border-white/15 bg-[#0c1220] text-white/65')}>
                  0{i + 1}
                </span>
                <div>
                  <h3 className="mt-0.5 font-display text-[18px] font-semibold tracking-[-0.02em] text-white">{title}</h3>
                  <p className="mt-1.5 text-[14px] leading-[1.75] text-muted">{text}</p>
                </div>
              </motion.li>
            ))}
          </ol>
        </Reveal>
        <Reveal delay={0.08} className="lg:sticky lg:top-24" y={36} x={18}>
          <div className="overflow-hidden rounded-2xl border border-white/10 bg-[#0e1524] shadow-[0_36px_90px_-45px_rgba(0,0,0,0.95)]">
            <div className="flex items-center justify-between gap-3 border-b border-white/8 bg-[linear-gradient(100deg,rgba(79,124,255,0.16),rgba(17,23,38,0))] px-5 py-4.5">
              <div>
                <span className="mb-1 block font-mono text-[10px] uppercase tracking-[0.12em] text-blue-light">跨仓交付记录</span>
                <strong className="font-display text-[20px] font-semibold tracking-[-0.02em] text-white">v2 · 待签收</strong>
              </div>
              <span className="whitespace-nowrap rounded-full border border-mint/25 bg-mint/10 px-2.5 py-1 font-mono text-[10.5px] text-mint">
                隔离 worktree × 2
              </span>
            </div>
            <div className="grid gap-2.5 border-b border-white/8 px-5 py-4.5 text-[13px]">
              {[
                ['任务', '跨仓修复 slugify 并同步文档示例', false],
                ['成员项目', 'matrix-relay · docs-site', false],
                ['跨仓契约', 'docs-site ↔ matrix-relay · v2 已冻结', true],
                ['基线', 'main × 2 · 源仓 HEAD 未移动', true],
              ].map(([k, v, mono]) => (
                <div key={String(k)} className="grid grid-cols-[72px_1fr] items-baseline gap-3">
                  <span className="font-mono text-[11px] text-white/35">{k}</span>
                  {mono ? (
                    <code className="border-0 bg-transparent p-0 font-mono text-[11.5px] text-white/75">{v}</code>
                  ) : (
                    <b className="font-medium text-white/85">{v}</b>
                  )}
                </div>
              ))}
            </div>
            <div className="grid grid-cols-1 gap-0.5 border-b border-white/8 px-5 py-2">
              {[
                ['matrix-relay/src/slug.js', '+4', '−1'],
                ['matrix-relay/test/slug.test.mjs', '+19', '−0'],
                ['docs-site/docs/api.md', '+6', '−2'],
              ].map(([file, plus, minus]) => (
                <div key={file} className="flex items-center gap-2.5 py-1.5 font-mono text-[11.5px]">
                  <code className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-white/70">{file}</code>
                  <span className="text-mint">{plus}</span>
                  <span className="text-[#ff9b8a]">{minus}</span>
                </div>
              ))}
            </div>
            <div className="grid gap-2.5 border-b border-white/8 px-5 py-4">
              {[
                ['联合测试', 'passed · 6 passed · 0 failed'],
                ['决定记录', 'dispatch_analysis → 契约对齐 → 返工 v1 → v2'],
              ].map(([k, v]) => (
                <div key={k} className="flex items-start gap-2.5 text-[12.5px]">
                  <i className="mt-[7px] size-1.5 shrink-0 rounded-full bg-blue-light" />
                  <span className="w-14 shrink-0 font-mono text-[11px] leading-relaxed text-white/35">{k}</span>
                  <b className="min-w-0 flex-1 font-mono text-[11.5px] font-medium leading-relaxed text-white/75">{v}</b>
                </div>
              ))}
            </div>
            <p className="px-5 pb-4.5 pt-3.5 text-[12.5px] leading-relaxed text-muted">
              签收只冻结这份跨仓记录，不会合并或推送。可按项目查看完整文件证据和交接包。
            </p>
          </div>
        </Reveal>
      </Container>
    </section>
  )
}

function FitAndStart({ onPlayDemo }: { onPlayDemo: () => void }) {
  const good = [
    '同时维护多个有关联的仓库，需要协调员判断哪些仓库参与、先后顺序和跨仓契约。',
    '任务很多，需要快速的类型分诊、优先级排序、风险判断和下一步分发建议。',
    '需要多 Agent 在各自隔离 worktree 并行执行，并且能保留交付记录和人工验收门。',
    '本机已经装了 PI、DSH、OpenCode，或有自己的 OpenAI 兼容服务，并愿意接入 System One 模型辅助决策。',
  ]
  const bad = [
    '只在单仓库里改一个小文件，不需要多项目协作、分发、契约或验收门。',
    '只想要网页聊天工具或移动端 App（项目不做移动端）。',
    '希望安装后无需配置模型、外部 CLI 或 System One 服务就能完成所有工作。',
    '希望 Agent 自动合并、推送和发布，不需要人工确认。',
    '需要正式版的稳定承诺。当前是 0.2.0 候选版，安装包默认未签名。',
  ]
  return (
    <>
      <section id="fit" className="relative border-t border-white/8 bg-[#080b14] py-24 sm:py-28">
        <Container className="grid grid-cols-1 items-start gap-12 lg:grid-cols-[0.78fr_1.22fr] lg:gap-16">
          <Reveal>
            <Kicker className="text-gold/90">Scope</Kicker>
            <SectionTitle className="mt-2">
              它适合谁，
              <br />
              不适合谁。
            </SectionTitle>
            <p className="mt-4 text-[15.5px] leading-[1.8] text-muted">
              项目还在 0.2.0 候选阶段，边界比较明确。下面这些情况供你判断。
            </p>
            <p className="mt-6 max-w-[420px] border-t border-white/8 pt-4 text-[12.5px] leading-relaxed text-dim">
              外部引擎、模型与 System One 服务按各自条款使用；OpenCode Go、HTTP 模型和 System One 调用会消耗对应账号额度或配额。
            </p>
          </Reveal>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Reveal y={32} scale={0.97}>
              <SpotlightCard className="h-full border-blue-light/20 bg-[linear-gradient(180deg,rgba(79,124,255,0.12),rgba(15,21,34,0.6))] p-6">
                <h3 className="mb-4 flex items-center gap-2 font-display text-[17px] font-semibold text-white">
                  <span className="grid size-6 place-items-center rounded-full bg-blue text-white">
                    <Check className="size-3.5" strokeWidth={2.6} />
                  </span>
                  可能适合
                </h3>
                <ul className="grid gap-3 text-[13.5px] leading-[1.72] text-white/70">
                  {good.map((li) => (
                    <li key={li} className="relative pl-4 before:absolute before:left-0 before:top-[9px] before:size-1 before:rounded-full before:bg-blue-light">
                      {li}
                    </li>
                  ))}
                </ul>
              </SpotlightCard>
            </Reveal>
            <Reveal delay={0.1} y={32} scale={0.97}>
              <SpotlightCard className="h-full p-6">
                <h3 className="mb-4 flex items-center gap-2 font-display text-[17px] font-semibold text-white/80">
                  <span className="grid size-6 place-items-center rounded-full border border-white/15 text-white/45">
                    <X className="size-3.5" strokeWidth={2.4} />
                  </span>
                  可能不适合
                </h3>
                <ul className="grid gap-3 text-[13.5px] leading-[1.72] text-muted">
                  {bad.map((li) => (
                    <li key={li} className="relative pl-4 before:absolute before:left-0 before:top-[9px] before:size-1 before:rounded-full before:bg-white/25">
                      {li}
                    </li>
                  ))}
                </ul>
              </SpotlightCard>
            </Reveal>
          </div>
        </Container>
      </section>

      <section id="start" className="relative overflow-hidden border-t border-white/8 py-24 sm:py-28">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(820px_500px_at_78%_30%,rgba(79,124,255,0.14),transparent_68%)]" aria-hidden="true" />
        <div className="line-grid pointer-events-none absolute inset-0 opacity-40" aria-hidden="true" />
        <Container className="relative grid grid-cols-1 items-center gap-12 lg:grid-cols-2 lg:gap-16">
          <Reveal>
            <Kicker className="text-blue-light">Get Started</Kicker>
            <SectionTitle className="mt-2">
              下载就能用，
              <br />
              也可以从源码跑起来。
            </SectionTitle>
            <p className="mt-4 text-[15.5px] leading-[1.8] text-muted">
              便携版解压到可写目录，双击 <code className="rounded border border-white/10 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[0.85em] text-white/85">Matrix Agent.exe</code>。需要 WebView2 Runtime 和本机 Git；Node 与 <code className="rounded border border-white/10 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[0.85em] text-white/85">matrix</code> CLI 已随包内置。
            </p>
            <div className="mt-7 flex flex-wrap gap-3">
              <Button asChild size="lg" className="shimmer-btn">
                <a href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">
                  下载 Windows 版
                  <Download className="size-4" />
                </a>
              </Button>
              <Button size="lg" variant="outline" onClick={onPlayDemo}>
                <Play className="size-4" />
                播放 16 秒演示
              </Button>
              <Button asChild size="lg" variant="glass">
                <a href="https://github.com/h995466039/Matrix-Agent" target="_blank" rel="noreferrer">
                  查看源码
                </a>
              </Button>
            </div>
            <div className="mt-7 flex flex-wrap gap-x-5 gap-y-2 border-t border-white/8 pt-4 text-[12.5px] text-white/45">
              {[
                ['用户指南', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/STUDIO_RELEASE.zh-CN.md'],
                ['供应商与模型', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/STUDIO_QUICKSTART.zh-CN.md'],
                ['matrix CLI', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/STUDIO_CLI.zh-CN.md'],
                ['桌面版打包', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/DESKTOP_BUILD.md'],
                ['README', 'https://github.com/h995466039/Matrix-Agent/blob/main/README.md'],
              ].map(([label, href]) => (
                <a key={label} href={href} target="_blank" rel="noreferrer" className="border-b border-white/15 pb-px transition-colors hover:border-blue-light hover:text-blue-light">
                  {label}
                </a>
              ))}
            </div>
          </Reveal>
          <div className="grid grid-cols-1 gap-3.5">
            <Reveal delay={0.08} x={26} y={16}>
              <CodeBlock
                id="cmd-source"
                label="从源码运行"
                lines={[
                  <span key="c" className="text-white/30"># Node.js &gt;= 24.9.0，支持 git worktree</span>,
                  'npm install',
                  'npm run setup',
                  <span key="s">npm start <span className="text-white/30">      # http://127.0.0.1:4080</span></span>,
                ]}
              />
            </Reveal>
            <Reveal delay={0.18} x={26} y={16}>
              <CodeBlock
                id="cmd-build"
                label="打包桌面版"
                lines={[
                  <span key="c" className="text-white/30"># 需要稳定版 Rust 与 WebView2</span>,
                  <span key="p">npm run desktop:portable <span className="text-white/30">  # 便携 ZIP</span></span>,
                  <span key="b">npm run desktop:build <span className="text-white/30">     # NSIS 安装包</span></span>,
                  'node bin/matrix.mjs --help',
                ]}
              />
            </Reveal>
          </div>
        </Container>
      </section>
    </>
  )
}

export default function App() {
  const [demoOpen, setDemoOpen] = useState(false)
  const [shot, setShot] = useState<Shot | null>(null)
  const heroRef = useRef<HTMLElement>(null)
  const scrollRaf = useRef(0)
  const { scrollYProgress } = useScroll()
  const { scrollYProgress: heroScroll } = useScroll({
    target: heroRef,
    offset: ['start start', 'end start'],
  })
  const bgY = useTransform(heroScroll, [0, 1], ['0%', '15%'])
  const bgScale = useTransform(heroScroll, [0, 1], [1, 1.08])
  const contentY = useTransform(heroScroll, [0, 1], ['0%', '-14%'])
  const contentOpacity = useTransform(heroScroll, [0, 0.9], [1, 0.12])

  // Silky eased anchor scrolling (independent of system reduced-motion settings).
  useEffect(() => {
    const cancel = () => {
      if (scrollRaf.current) {
        cancelAnimationFrame(scrollRaf.current)
        scrollRaf.current = 0
      }
    }
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = (event.target as Element | null)?.closest?.('a[href^="#"]') as HTMLAnchorElement | null
      if (!anchor) return
      const hash = anchor.getAttribute('href')
      if (!hash || hash === '#') return
      const el = hash === '#top' ? document.getElementById('top') : document.getElementById(hash.slice(1))
      if (!el) return
      event.preventDefault()
      cancel()
      const start = window.scrollY
      const end = hash === '#top' ? 0 : Math.max(0, el.getBoundingClientRect().top + window.scrollY - 80)
      const dist = end - start
      history.replaceState(null, '', hash)
      if (Math.abs(dist) < 4) return
      const duration = Math.min(1200, Math.max(520, Math.abs(dist) * 0.5))
      const started = performance.now()
      const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
      const tick = (now: number) => {
        const p = Math.min(1, (now - started) / duration)
        window.scrollTo({ top: start + dist * ease(p), behavior: 'instant' as ScrollBehavior })
        scrollRaf.current = p < 1 ? requestAnimationFrame(tick) : 0
      }
      scrollRaf.current = requestAnimationFrame(tick)
    }
    document.addEventListener('click', onClick)
    window.addEventListener('wheel', cancel, { passive: true })
    window.addEventListener('touchstart', cancel, { passive: true })
    return () => {
      cancel()
      document.removeEventListener('click', onClick)
      window.removeEventListener('wheel', cancel)
      window.removeEventListener('touchstart', cancel)
    }
  }, [])

  return (
      <div id="top" className="min-h-screen overflow-x-clip bg-bg text-white">
        <motion.div
          className="fixed inset-x-0 top-0 z-[60] h-[2px] origin-left bg-gradient-to-r from-blue via-cyan to-mint shadow-[0_0_14px_rgba(91,215,255,0.85)]"
          style={{ scaleX: scrollYProgress }}
          aria-hidden="true"
        />
        <Navbar onPlayDemo={() => setDemoOpen(true)} />

        <main>
          {/* Hero */}
          <section
            ref={heroRef}
            className="relative flex min-h-[100svh] flex-col justify-center overflow-hidden pb-20 pt-28"
            onPointerMove={(event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              event.currentTarget.style.setProperty('--hx', `${((event.clientX - rect.left) / rect.width) * 100}%`)
              event.currentTarget.style.setProperty('--hy', `${((event.clientY - rect.top) / rect.height) * 100}%`)
            }}
          >
            <motion.div className="absolute inset-0" style={{ y: bgY, scale: bgScale }} aria-hidden="true">
              <div className="hero-bg" style={{ backgroundImage: 'url(assets/hero-art.webp)' }} />
              <div className="hero-overlay" />
              <Particles count={24} />
            </motion.div>
            <div className="hero-cursor-glow" aria-hidden="true" />

            {/* Left floating category rail (AgentScope style) */}
            <aside className="absolute left-[max(24px,calc((100vw-1440px)/2+24px))] top-1/2 z-20 hidden w-[248px] -translate-y-[44%] flex-col xl:flex">
              {HERO_LINKS.map((link, i) => (
                <motion.div
                  key={link.href}
                  className="flex flex-col items-center"
                  initial={{ opacity: 0, x: -18 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ duration: 0.6, delay: 0.2 + i * 0.09, ease: [0.22, 1, 0.36, 1] }}
                >
                  {i > 0 ? (
                    <span className="flex h-7 flex-col items-center justify-center gap-1">
                      <span className="h-1.5 w-px bg-white/25" />
                      <span className="hero-rail-dot rail-pulse" style={{ animationDelay: `${i * 0.5}s` }} />
                      <span className="h-1.5 w-px bg-white/25" />
                    </span>
                  ) : null}
                  <a
                    href={link.href}
                    className="hero-glass group w-full rounded-xl px-4 py-3 text-center transition-all duration-200 hover:-translate-y-0.5 hover:border-blue-light/45 hover:bg-[#101a2e]/80 hover:shadow-[0_0_36px_-12px_rgba(79,124,255,0.75)]"
                  >
                    <b className="block font-display text-[13.5px] font-semibold text-white">{link.title}</b>
                    <small className="mt-0.5 block text-[10.5px] text-white/45">{link.sub}</small>
                  </a>
                </motion.div>
              ))}
            </aside>

            <motion.div
              className="relative z-10 mx-auto flex w-[min(1180px,calc(100%-40px))] flex-1 flex-col items-center justify-center text-center sm:w-[min(1180px,calc(100%-56px))]"
              style={{ y: contentY, opacity: contentOpacity }}
            >
              <Reveal>
                <Badge className="border-white/15 bg-[#081021]/55 text-white/75">
                  <i className="size-1.5 rounded-full bg-gold pulse-soft" />
                  0.2.0 候选版 · Windows x64 · 本地运行 · 源码公开
                </Badge>
              </Reveal>
              <Reveal delay={0.06}>
                <div className="mt-7 flex flex-col items-center">
                  <img
                    src="assets/mark.svg"
                    width={78}
                    height={78}
                    alt=""
                    className="logo-float drop-shadow-[0_0_28px_rgba(91,160,255,0.6)]"
                  />
                  <h1 className="hero-title-grad font-display text-[clamp(3.2rem,8.4vw,7rem)] font-bold leading-[1] tracking-[-0.055em]">
                    Matrix Agent
                  </h1>
                </div>
              </Reveal>
              <Reveal delay={0.12}>
                <p className="mt-4 font-display text-[clamp(1.25rem,2.4vw,2rem)] font-medium tracking-[-0.02em] text-white">
                  多项目协作，难点在判断和分发
                </p>
                <p className="mx-auto mt-6 max-w-[680px] text-pretty text-[15px] leading-[1.8] text-white/70 sm:text-[16px]">
                  本地运行的多项目、多仓库、多 Agent 协作工作台。协作空间接入多个仓库，System One 模型辅助协调员做结构化判断与分发，多 Agent 在隔离 worktree 执行，用跨仓契约、联合测试和验收门收口。
                </p>
              </Reveal>
              <Reveal delay={0.18}>
                <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
                  <Button asChild size="lg" className="shimmer-btn breathing-glow">
                    <a href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">
                      下载 Windows 版
                      <Download className="size-4" />
                    </a>
                  </Button>
                  <Button size="lg" variant="glass" onClick={() => setDemoOpen(true)}>
                    <Play className="size-4" />
                    播放 16 秒演示
                  </Button>
                </div>
              </Reveal>
              <Reveal delay={0.22} className="mt-7 xl:hidden">
                <div className="flex flex-wrap justify-center gap-2">
                  {HERO_LINKS.map((link) => (
                    <a
                      key={link.href}
                      href={link.href}
                      className="hero-glass rounded-full px-3.5 py-1.5 font-mono text-[11px] text-white/70 transition-colors hover:border-blue-light/40 hover:text-white"
                    >
                      {link.title}
                    </a>
                  ))}
                </div>
              </Reveal>
            </motion.div>

            <a
              href="#scheme"
              className="relative z-10 mt-10 flex flex-col items-center gap-2 font-mono text-[10px] uppercase tracking-[0.24em] text-white/45 transition-colors hover:text-white"
            >
              PRESS ANY BUTTON TO EXPLORE
              <span className="scroll-bounce inline-block text-[15px] leading-none">↓</span>
            </a>
          </section>

          {/* Engine marquee */}
          <div className="border-y border-white/8 bg-[#070a12] py-4">
            <Marquee duration={42}>
              {ENGINES.map((engine) => (
                <span key={engine} className="mx-7 inline-flex shrink-0 items-center gap-2.5 font-mono text-[12px] text-white/45">
                  <i className="size-1.5 rounded-full bg-blue-light/70" />
                  {engine}
                </span>
              ))}
            </Marquee>
          </div>

          {/* Scheme */}
          <section id="scheme" className="relative overflow-hidden py-24 sm:py-28">
            <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(900px_520px_at_50%_0%,rgba(79,124,255,0.08),transparent_68%)]" aria-hidden="true" />
            <div className="section-orb-wrap" aria-hidden="true">
              <div className="glow-orb glow-orb-a -right-32 top-[6%]" />
              <div className="glow-orb glow-orb-b -left-40 top-[52%]" />
            </div>
            <Container className="relative">
              <Reveal className="max-w-[820px]">
                <Kicker className="text-blue-light">Core Scheme</Kicker>
                <SectionTitle className="mt-2">为多项目、多 Agent 协作而生</SectionTitle>
                <p className="mt-4 text-[15.5px] leading-[1.85] text-muted">
                  让模型写代码已经是基础能力。真正麻烦的是：一个任务该叫哪些仓库参与、先做什么、接口怎么对、谁在哪个工作树里干、什么时候该停下来问人。Matrix Agent 把 System One 判断、协调员编排、任务分发和验收门放进同一套流程。
                </p>
              </Reveal>

              <motion.div
                initial={{ opacity: 0, y: 24 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, amount: 0.4 }}
                transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
                className="mt-9 flex flex-wrap items-center gap-x-2 gap-y-2 rounded-2xl border border-white/8 bg-[#0c1220]/70 px-4 py-3 font-mono text-[11px] text-white/55 sm:gap-x-3"
              >
                {['任务进入空间', 'System One 判断', '协调员编排', '分发与隔离执行', '验收与交付'].map((step, i) => (
                  <motion.span
                    key={step}
                    initial={{ opacity: 0, x: -12 }}
                    whileInView={{ opacity: 1, x: 0 }}
                    viewport={{ once: true, amount: 0.4 }}
                    transition={{ duration: 0.45, delay: 0.1 + i * 0.06, ease: [0.22, 1, 0.36, 1] }}
                    className="flex items-center gap-2 sm:gap-3"
                  >
                    <span className="flex items-center gap-1.5">
                      <span className="text-blue-light">0{i + 1}</span>
                      {step}
                    </span>
                    {i < 4 ? <ArrowRight className="size-3 text-white/25" /> : null}
                  </motion.span>
                ))}
              </motion.div>

              <div className="mt-12">
                <Reveal y={24}>
                  <CategoryHead
                    tag="CORE CAPABILITIES"
                    title="协作空间、分发与验收"
                    desc="多个仓库作为同一个任务的成员；判断落成计划与契约，任务分给 Agent 和隔离 worktree，最后用联合测试和门禁收口。"
                  />
                </Reveal>
                <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                  <SchemeCard
                    preview={<SpacePreview />}
                    tag="MULTI-REPO SPACE"
                    title="多项目协作空间"
                    desc="把本地 Git 仓库编进同一个协作空间。每个成员项目有自己的分支和 worktree，空间可为成员创建独立 linked worktree；会话和工具按成员项目校验权限。跨仓接口用契约交接，按项目汇总分析、步骤和证据。"
                    points={['成员项目按范围校验工具权限', '空间独立 worktree，失效不回退主树', '跨仓契约冻结 + 联合测试门禁']}
                  />
                  <SchemeCard
                    preview={<DispatchPreview />}
                    tag="COORDINATION & DELIVERY"
                    title="协调、分发与交付"
                    desc="协调员根据 System One 建议排计划、定契约、拆步骤，再按仓库把步骤分派给对应 Agent 会话或新启动的 worker。执行层用 Collab 的 Run / Task / Message / Dispatch / Worker / Gate 管理任务板和通信。"
                    points={['派发给已有会话或按任务启动新 worker', '收件箱支持等待语义，派发状态持久化', '交付修订保存 Diff、测试与决定记录，签收不合并']}
                    delay={0.1}
                  />
                </div>

                <div id="system-one">
                  <SystemOneHighlight />
                </div>
              </div>
            </Container>
          </section>

          <WorkbenchSection onShot={setShot} onPlayDemo={() => setDemoOpen(true)} />
          <WorkflowSection />
          <ToolsSection />
          <FitAndStart onPlayDemo={() => setDemoOpen(true)} />
        </main>

        <footer className="border-t border-white/8 bg-[#070a12] py-10">
          <Reveal y={18} scale={1}>
            <Container className="flex flex-col items-center gap-5 text-center">
              <a href="#top" className="flex items-center gap-2.5">
                <img src="assets/mark.svg" width={30} height={30} alt="" className="drop-shadow-[0_0_8px_rgba(91,160,255,0.35)]" />
                <span className="font-display text-[17px] font-bold tracking-[-0.02em] text-white">Matrix Agent</span>
              </a>
              <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-[12.5px] text-white/50">
                <a className="transition-colors hover:text-white" href="https://github.com/h995466039/Matrix-Agent" target="_blank" rel="noreferrer">GitHub</a>
                <a className="transition-colors hover:text-white" href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">Releases</a>
                <a className="transition-colors hover:text-white" href="https://github.com/h995466039/Matrix-Agent/blob/main/README.md" target="_blank" rel="noreferrer">文档</a>
                <a className="transition-colors hover:text-white" href="https://github.com/h995466039/Matrix-Agent/blob/main/docs/STUDIO_CLI.zh-CN.md" target="_blank" rel="noreferrer">CLI</a>
                <a className="transition-colors hover:text-white" href="#top">回到顶部 ↑</a>
              </div>
              <p className="max-w-[640px] text-[11.5px] leading-relaxed text-white/30">
                Matrix Agent 0.2.0 候选版 · 本地运行 · 源码公开 · 外部引擎与模型自备 · 安装包默认未签名
              </p>
              <p className="font-mono text-[10px] leading-relaxed text-white/20">
                Built with React · Tailwind CSS · Radix UI / shadcn-style components · Motion · Lucide · Magic UI / Aceternity UI inspired patterns (MIT)
              </p>
            </Container>
          </Reveal>
        </footer>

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
                className="mt-4 block w-full rounded-xl border border-white/10 bg-white"
                controls
                autoPlay
                muted
                playsInline
                poster="assets/demo-poster.webp"
                src="assets/demo.webm"
              />
            </div>
          </DialogContent>
        </Dialog>

        <Dialog open={!!shot} onOpenChange={(open) => !open && setShot(null)}>
          <DialogContent>
            {shot ? (
              <div className="p-4 sm:p-5">
                <div className="pr-10">
                  <DialogTitle>{shot.title}</DialogTitle>
                  <DialogDescription className="mt-1">{shot.desc}</DialogDescription>
                </div>
                <img className="mt-4 block max-h-[72vh] w-full rounded-xl border border-white/10 bg-white object-contain" src={shot.src} alt={shot.title} />
              </div>
            ) : null}
          </DialogContent>
        </Dialog>
      </div>
  )
}
