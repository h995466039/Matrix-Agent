import { useEffect, useRef, useState, type ReactNode } from 'react'
import { MotionConfig, motion } from 'motion/react'
import {
  ArrowRight,
  ArrowUpRight,
  Boxes,
  Check,
  ChevronRight,
  Clock,
  Copy,
  Download,
  FileCode2,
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
  caption: string
  src: string
}

const TOUR: TourItem[] = [
  {
    id: 'agents',
    index: '01',
    title: 'Agents 引擎',
    caption: '统一探测 PI、DeepSeek Harness、OpenCode、Claude Code、Codex、Gemini CLI 与自定义 CLI 的状态和可用能力。',
    src: 'assets/screenshots/agents.webp',
  },
  {
    id: 'models',
    index: '02',
    title: '模型',
    caption: '模型列表与详情：上下文窗口、输入类型、推理强度、来源和探测结果。',
    src: 'assets/screenshots/models.webp',
  },
  {
    id: 'permissions',
    index: '03',
    title: '会话权限',
    caption: '四档会话权限与全局默认分离：询问批准、接受编辑、替我批准、完全访问。',
    src: 'assets/screenshots/permissions.webp',
  },
  {
    id: 'orchestration',
    index: '04',
    title: '编排',
    caption: '输入目标，先预演计划，再由受控调度器派发；需要审批的步骤会停下来等待确认。',
    src: 'assets/screenshots/orchestration.webp',
  },
  {
    id: 'bots',
    index: '05',
    title: 'Bots',
    caption: 'Bot 绑定默认模型、工具、模板和运行策略，待处理请求集中管理。',
    src: 'assets/screenshots/bots.webp',
  },
  {
    id: 'library',
    index: '06',
    title: '技能与 MCP',
    caption: '管理技能、MCP 服务器连接和本地声明式插件，不下载执行远程代码。',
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

function Container({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('mx-auto w-[min(1160px,calc(100%-40px))] sm:w-[min(1160px,calc(100%-48px))]', className)}>{children}</div>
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
      initial={{ opacity: 0, y: 16 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-8% 0px' }}
      transition={{ duration: 0.5, delay, ease: [0.22, 1, 0.36, 1] }}
      className={className}
    >
      {children}
    </motion.div>
  )
}

function Kicker({ children, light = false, className }: { children: ReactNode; light?: boolean; className?: string }) {
  return (
    <p className={cn('mb-4 flex items-center gap-2 font-mono text-[11px] font-medium uppercase tracking-[0.12em]', light ? 'text-mint-bright' : 'text-mint', className)}>
      <span className={cn('inline-block h-px w-6', light ? 'bg-mint-bright/70' : 'bg-mint/60')} />
      {children}
    </p>
  )
}

function WindowBar({ title, right }: { title: string; right?: string }) {
  return (
    <div className="flex h-10 items-center gap-2.5 border-b border-white/10 bg-ink px-3.5">
      <span className="flex gap-1.5">
        <i className="size-2.5 rounded-full bg-[#ff7b5c]" />
        <i className="size-2.5 rounded-full bg-[#ffc477]" />
        <i className="size-2.5 rounded-full bg-mint-bright" />
      </span>
      <span className="text-[12px] font-semibold text-paper/90">{title}</span>
      {right ? (
        <span className="ml-auto rounded-full border border-white/12 px-2.5 py-0.5 font-mono text-[10px] text-paper/55">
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
    <div className="overflow-hidden rounded-2xl border border-white/12 bg-[#0a1211]">
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-2.5 font-mono text-[11.5px] text-paper/50">
        <span>{label}</span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1.5 rounded-md border border-white/12 bg-white/[0.04] px-2 py-1 text-[10.5px] text-paper/80 transition-colors hover:bg-white/10"
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre id={id} className="overflow-x-auto p-4 font-mono text-[12px] leading-[1.9] text-[#d5e3df]">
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
      className="block aspect-[16/10] w-full bg-white object-cover object-left-top"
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

function Navbar({ onPlayDemo }: { onPlayDemo: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <div className="border-b border-white/10 bg-ink text-paper">
        <Container className="flex h-9 items-center justify-between gap-4 text-[11.5px]">
          <p className="flex items-center gap-2 truncate font-mono text-paper/70">
            <span className="size-1.5 shrink-0 rounded-full bg-mint-bright pulse-dot" />
            0.2.0 候选版已发布 · 多项目协作空间 · System One 辅助决策
          </p>
          <a
            href="https://github.com/h995466039/Matrix-Agent/releases"
            target="_blank"
            rel="noreferrer"
            className="hidden shrink-0 items-center gap-1 font-mono text-mint-bright transition-opacity hover:opacity-80 sm:inline-flex"
          >
            下载 Windows 版 <ArrowUpRight className="size-3.5" />
          </a>
        </Container>
      </div>
      <header className="sticky top-0 z-40 border-b border-line bg-paper/95">
        <Container className="flex h-16 items-center gap-5">
          <a href="#top" className="flex items-center gap-2.5 font-display text-[17px] font-semibold tracking-[-0.02em] text-ink">
            <img src="assets/mark.svg" width={32} height={32} alt="" className="rounded-lg" />
            Matrix Agent
          </a>
          <nav className="ml-4 hidden items-center gap-6 text-[13.5px] text-muted lg:flex" aria-label="主导航">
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
              className="hidden h-9 items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-muted transition-colors hover:bg-ink/[0.05] hover:text-ink sm:inline-flex"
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
              className="grid size-9 place-items-center rounded-lg border border-ink/15 text-ink lg:hidden"
            >
              {open ? <X className="size-4" /> : <Menu className="size-4" />}
            </button>
          </div>
        </Container>
        {open ? (
          <div className="border-t border-line bg-paper lg:hidden">
            <Container className="grid gap-1 py-3 text-sm text-ink-2">
              {NAV.map((item) => (
                <a key={item.href} href={item.href} onClick={() => setOpen(false)} className="rounded-lg px-3 py-2.5 hover:bg-ink/[0.05]">
                  {item.label}
                </a>
              ))}
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  onPlayDemo()
                }}
                className="rounded-lg px-3 py-2.5 text-left hover:bg-ink/[0.05]"
              >
                播放 16 秒演示
              </button>
            </Container>
          </div>
        ) : null}
      </header>
    </>
  )
}

function HeroBoard() {
  return (
    <div className="relative mx-auto w-full max-w-[560px] lg:mx-0">
      <div className="pointer-events-none absolute -right-10 -top-12 size-[270px] rounded-full bg-mint-bright/70 sm:size-[320px]" aria-hidden="true" />
      <div className="pointer-events-none absolute -bottom-10 -left-8 size-36 rounded-full border-[14px] border-orange/70" aria-hidden="true" />
      <div className="dot-grid pointer-events-none absolute -left-10 top-24 h-36 w-32 opacity-60" aria-hidden="true" />

      <div className="relative rounded-[22px] border-2 border-ink bg-card shadow-[10px_10px_0_#101513]">
        <div className="flex h-11 items-center gap-2.5 border-b-2 border-ink bg-paper-2 px-4">
          <span className="flex gap-1.5">
            <i className="size-2.5 rounded-full border border-ink/25 bg-orange" />
            <i className="size-2.5 rounded-full border border-ink/25 bg-[#ffc477]" />
            <i className="size-2.5 rounded-full border border-ink/25 bg-mint-bright" />
          </span>
          <span className="font-mono text-[11px] text-ink-2">space · matrix-relay</span>
          <span className="ml-auto rounded-full border border-ink/15 bg-card px-2.5 py-0.5 font-mono text-[9.5px] text-muted">3 个成员项目</span>
        </div>
        <div className="p-4 sm:p-5">
          <div className="flex flex-wrap gap-2">
            {['matrix-relay', 'docs-site', 'api-gateway'].map((repo, i) => (
              <span
                key={repo}
                className={cn(
                  'rounded-lg border px-2.5 py-1 font-mono text-[11px]',
                  i === 0 ? 'border-ink bg-ink text-paper' : 'border-ink/15 bg-paper text-ink-2',
                )}
              >
                {repo}
              </span>
            ))}
          </div>

          <div className="mt-3.5 rounded-2xl border border-white/10 bg-ink p-4 text-paper">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-2 font-mono text-[9.5px] tracking-[0.1em] text-mint-bright">
                <i className="size-1.5 rounded-full bg-mint-bright" />
                SYSTEM ONE ADVISOR
              </span>
              <span className="font-mono text-[9.5px] text-paper/45">jev-latest</span>
            </div>
            <div className="mt-3 grid gap-2">
              {[
                { type: 'choice', name: 'next_action', value: 'dispatch_analysis', p: '0.84', w: '84%', color: 'text-mint-bright border-mint-bright/30 bg-mint-bright/10', bar: 'bg-mint-bright' },
                { type: 'choice', name: 'repos', value: 'matrix-relay · docs-site', p: '0.88', w: '88%', color: 'text-[#ffc477] border-[#ffc477]/30 bg-[#ffc477]/10', bar: 'bg-[#ffc477]' },
                { type: 'noul', name: 'needs_human', value: '0.18 · 低', p: '', w: '18%', color: 'text-[#a99bff] border-[#a99bff]/30 bg-[#a99bff]/10', bar: 'bg-[#a99bff]' },
              ].map((row) => (
                <div key={row.name} className="rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className={cn('rounded-md border px-1.5 py-0.5 font-mono text-[9px]', row.color)}>{row.type}</span>
                    <b className="font-mono text-[11px] font-medium text-paper/85">{row.name}</b>
                    <span className="ml-auto font-mono text-[10.5px] text-paper/70">
                      {row.value}
                      {row.p ? <em className="ml-1.5 not-italic text-mint-bright">{row.p}</em> : null}
                    </span>
                  </div>
                  <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/10">
                    <div className={cn('bar-grow h-full rounded-full', row.bar)} style={{ width: row.w }} />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="mt-3.5 grid grid-cols-3 gap-2">
            {[
              { name: 'Atlas', role: '只读分析', wt: 'matrix-relay', color: 'bg-mint-bright' },
              { name: 'Forge', role: '隔离写步骤', wt: 'docs-site', color: 'bg-orange' },
              { name: 'Gate', role: '契约与验收', wt: 'joint test', color: 'bg-[#a99bff]' },
            ].map((agent) => (
              <div key={agent.name} className="rounded-xl border border-ink/12 bg-paper px-2.5 py-2.5">
                <div className="flex items-center gap-1.5">
                  <i className={cn('size-2 rounded-full', agent.color)} />
                  <b className="text-[11.5px] font-semibold text-ink">{agent.name}</b>
                </div>
                <p className="mt-1 text-[10px] leading-snug text-muted">{agent.role}</p>
                <span className="mt-1.5 inline-block max-w-full truncate rounded-md border border-ink/10 bg-card px-1.5 py-0.5 font-mono text-[8.5px] text-ink-2">
                  {agent.wt}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="pointer-events-none absolute -right-3 -top-5 hidden rotate-2 items-center gap-2 rounded-xl border-2 border-ink bg-mint-bright px-3 py-1.5 shadow-[4px_4px_0_#101513] sm:flex">
        <Layers className="size-3.5" />
        <span className="font-mono text-[10.5px] font-medium">隔离 worktree × 2</span>
      </div>
      <div className="pointer-events-none absolute -bottom-7 -left-4 hidden rotate-[-1.5deg] items-center gap-2.5 rounded-xl border-2 border-ink bg-card px-3.5 py-2.5 shadow-[5px_5px_0_#101513] sm:flex">
        <span className="grid size-7 place-items-center rounded-lg bg-orange-soft text-orange">
          <Check className="size-4" strokeWidth={2.5} />
        </span>
        <span>
          <b className="block font-display text-[11.5px] leading-tight">交付 v2 · 待签收</b>
          <small className="block text-[10px] leading-tight text-muted">联合测试 passed · 不自动合并</small>
        </span>
      </div>
    </div>
  )
}

function SystemOneConsole({ dark = true }: { dark?: boolean }) {
  const rows = [
    { type: 'choice', name: 'next_action', q: '下一步该做什么？', answer: 'dispatch_analysis', score: '0.84', w: '84%', bar: 'bg-mint-bright', tag: 'border-mint-bright/30 bg-mint-bright/10 text-mint-bright' },
    { type: 'choice', name: 'repos', q: '哪些仓库先参与分析？', answer: 'matrix-relay · docs-site', score: '0.88', w: '88%', bar: 'bg-[#ffc477]', tag: 'border-[#ffc477]/30 bg-[#ffc477]/10 text-[#ffc477]' },
    { type: 'score', name: 'risk', q: '这次改动的风险等级', answer: '中风险', score: '0.72', w: '72%', bar: 'bg-[#a99bff]', tag: 'border-[#a99bff]/30 bg-[#a99bff]/10 text-[#a99bff]' },
    { type: 'noul', name: 'needs_human', q: '需要人工确认后再继续？', answer: '0.18 · 低', score: '', w: '18%', bar: 'bg-mint-bright', tag: 'border-mint-bright/30 bg-mint-bright/10 text-mint-bright' },
  ]
  return (
    <div
      className={cn(
        'beam overflow-hidden rounded-2xl border border-white/12 bg-[#101a18] text-paper shadow-[0_40px_90px_-40px_rgba(0,0,0,0.8)]',
      )}
      style={{ ['--beam-color' as string]: '#7be8cf', ['--beam-color-2' as string]: '#ff8a5c', ['--beam-duration' as string]: '9s' }}
    >
      <div className="flex items-center justify-between border-b border-white/10 bg-white/[0.03] px-4 py-3.5">
        <span className="inline-flex items-center gap-2 font-mono text-[10px] tracking-[0.1em] text-mint-bright">
          <i className="size-1.5 rounded-full bg-mint-bright" />
          SYSTEM ONE ADVISOR
        </span>
        <code className="border-0 bg-transparent p-0 font-mono text-[11px] text-paper/50">jev-latest</code>
      </div>
      <div className="flex items-baseline gap-2.5 border-b border-white/10 px-4 py-3">
        <span className="font-mono text-[9.5px] tracking-[0.1em] text-paper/35">STATE</span>
        <code className="truncate border-0 bg-transparent p-0 font-mono text-[11px] text-paper/55">space: matrix-relay · 3 repos · task: 修复 slugify 边界</code>
      </div>
      <div className="grid gap-2.5 px-4 py-4">
        {rows.map((row) => (
          <div key={row.name} className="rounded-xl border border-white/10 bg-white/[0.035] px-3 py-3">
            <div className="grid grid-cols-[52px_1fr_auto] items-center gap-3">
              <span className={cn('rounded-md border py-1 text-center font-mono text-[9.5px]', row.tag)}>{row.type}</span>
              <div className="min-w-0">
                <b className="block font-mono text-[11.5px] font-medium text-paper/90">{row.name}</b>
                <small className="mt-0.5 block text-[10.5px] text-paper/45">{row.q}</small>
              </div>
              <div className="text-right">
                <span className="whitespace-nowrap text-[12px] text-paper/85">{row.answer}</span>
                {row.score ? <em className="ml-1.5 font-mono text-[10.5px] not-italic text-mint-bright">{row.score}</em> : null}
              </div>
            </div>
            <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-white/10">
              <div className={cn('bar-grow h-full rounded-full', row.bar)} style={{ width: row.w }} />
            </div>
          </div>
        ))}
      </div>
      <div className="flex items-start gap-2.5 border-t border-white/10 bg-mint-bright/[0.07] px-4 py-3.5">
        <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-mint-bright text-ink">
          <Check className="size-3" strokeWidth={2.5} />
        </span>
        <div>
          <b className="block text-[12.5px] text-paper">协调员据此分发</b>
          <small className="mt-0.5 block text-[11.5px] leading-relaxed text-paper/55">
            先向 matrix-relay 与 docs-site 派发只读分析；risk = 中风险，无需升级人工；分析和计划回报后再决定契约与写步骤。
          </small>
        </div>
      </div>
    </div>
  )
}

function SchemeMosaic() {
  return (
    <div className="mt-11 grid gap-4 lg:grid-cols-12">
      <Reveal className="lg:col-span-7">
        <article className="lift relative flex h-full flex-col overflow-hidden rounded-[24px] border border-line bg-card p-7 sm:p-8 lg:p-9">
          <div className="dot-grid pointer-events-none absolute right-6 top-6 h-20 w-28 opacity-40" aria-hidden="true" />
          <div className="flex items-center gap-2.5">
            <span className="grid size-9 place-items-center rounded-xl bg-mint-soft text-mint">
              <Boxes className="size-[18px]" />
            </span>
            <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-mint">01 · 协作空间</span>
          </div>
          <h3 className="mt-5 font-display text-[26px] font-semibold leading-[1.2] tracking-[-0.025em] text-ink sm:text-[30px]">
            多个仓库，
            <br />
            同一个任务上下文。
          </h3>
          <p className="mt-3 max-w-[560px] text-[14.5px] leading-[1.78] text-muted">
            把本地 Git 仓库编进同一个协作空间。每个成员项目有自己的分支和 worktree，空间可为成员创建独立 linked worktree；会话和工具按成员项目校验权限。跨仓接口用契约交接，按项目汇总分析、步骤和证据。
          </p>
          <div className="mt-7 flex flex-wrap items-center gap-2">
            {['matrix-relay', 'docs-site', 'api-gateway'].map((repo) => (
              <span key={repo} className="rounded-lg border border-ink/15 bg-paper px-2.5 py-1 font-mono text-[11px] text-ink-2">{repo}</span>
            ))}
            <ArrowRight className="mx-1 size-4 text-dim" />
            {['成员权限校验', '空间 worktree', '契约 v2', '联合测试'].map((chip) => (
              <span key={chip} className="rounded-lg border border-mint/25 bg-mint-soft px-2.5 py-1 font-mono text-[11px] text-mint">{chip}</span>
            ))}
          </div>
        </article>
      </Reveal>

      <Reveal delay={0.05} className="lg:col-span-5">
        <article className="lift relative flex h-full flex-col overflow-hidden rounded-[24px] border border-ink bg-ink p-7 text-paper sm:p-8">
          <div className="flex items-center gap-2.5">
            <span className="grid size-9 place-items-center rounded-xl bg-white/10 text-mint-bright">
              <Sparkles className="size-[18px]" />
            </span>
            <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-mint-bright">02 · System One</span>
          </div>
          <h3 className="mt-5 font-display text-[24px] font-semibold leading-[1.2] tracking-[-0.025em] text-white">
            先做判断，再谈怎么分发。
          </h3>
          <p className="mt-3 text-[14px] leading-[1.75] text-paper/60">
            协调员要判断任务类型、优先级、哪些仓库参与、风险高低、是否升级人工。把空间、任务、仓库和近期状态作为 state 交给 System One 模型，直接得到类型化答案、概率和置信度。
          </p>
          <div className="mt-auto overflow-hidden rounded-xl border border-white/10 bg-white/[0.035] pt-1.5 font-mono text-[11px]">
            {[
              ['分诊', 'task_type = build · 0.91'],
              ['选仓', 'matrix-relay 0.88 · docs-site 0.71'],
              ['升级', 'needs_human = 0.18'],
              ['分发', 'next_action = dispatch_analysis · 0.84'],
            ].map(([k, v], i) => (
              <div key={k} className={cn('flex items-center gap-3 px-3 py-2', i > 0 && 'border-t border-white/10')}>
                <span className="w-9 shrink-0 text-paper/40">{k}</span>
                <code className="truncate border-0 bg-transparent p-0 font-mono text-[11px] text-paper/80">{v}</code>
              </div>
            ))}
          </div>
        </article>
      </Reveal>

      <Reveal className="lg:col-span-5">
        <article className="lift flex h-full flex-col rounded-[24px] border border-mint/25 bg-mint-soft p-7 sm:p-8">
          <div className="flex items-center gap-2.5">
            <span className="grid size-9 place-items-center rounded-xl bg-mint text-white">
              <Route className="size-[18px]" />
            </span>
            <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-mint">03 · 协调与分发</span>
          </div>
          <h3 className="mt-5 font-display text-[22px] font-semibold leading-[1.22] tracking-[-0.02em] text-ink">
            把判断落成计划、任务板和派发。
          </h3>
          <p className="mt-3 text-[14px] leading-[1.75] text-ink-2/75">
            协调员根据建议排计划、定契约、拆步骤，再按仓库把步骤分派给对应 Agent 会话或新启动的 worker。执行层用 Collab 的 Run / Task / Message / Dispatch / Worker / Gate 管理任务板和通信。
          </p>
          <div className="mt-auto flex flex-wrap items-center gap-1.5 rounded-xl border border-mint/25 bg-card/70 p-3">
            {['建议', 'Plan', 'Task', 'Dispatch', 'Worker', 'Gate'].map((step, i) => (
              <span key={step} className="flex items-center gap-1.5">
                <span className={cn('rounded-md border px-2 py-1 font-mono text-[11px]', step === 'Gate' ? 'border-orange/30 bg-orange-soft text-orange' : 'border-ink/12 bg-card text-ink-2')}>
                  {step}
                </span>
                {i < 5 ? <ArrowRight className="size-3 text-ink/35" /> : null}
              </span>
            ))}
          </div>
        </article>
      </Reveal>

      <Reveal delay={0.05} className="lg:col-span-7">
        <article className="lift flex h-full flex-col rounded-[24px] border border-orange/25 bg-orange-soft p-7 sm:p-8 lg:p-9">
          <div className="flex items-center gap-2.5">
            <span className="grid size-9 place-items-center rounded-xl bg-orange text-white">
              <ShieldCheck className="size-[18px]" />
            </span>
            <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-orange">04 · 隔离与验收</span>
          </div>
          <h3 className="mt-5 font-display text-[26px] font-semibold leading-[1.2] tracking-[-0.025em] text-ink sm:text-[30px]">
            各自干活，
            <br />
            靠契约和门禁收口。
          </h3>
          <p className="mt-3 max-w-[560px] text-[14.5px] leading-[1.78] text-ink-2/75">
            多仓改动靠契约版本对齐；联合测试按提交准备快照并校验结果；交付把步骤、契约、尝试、检查和公开记录固化成修订。门禁检查在途作业、验证与待办，签收只冻结记录，不合并、不推送。低于置信度阈值的 System One 建议会交回规则或人工。
          </p>
          <div className="mt-7 flex flex-wrap gap-2">
            {['契约冻结 v2', '联合测试 passed', '交付修订 v2', '门禁放行', '签收冻结'].map((chip) => (
              <span key={chip} className="rounded-lg border border-ink/15 bg-card px-2.5 py-1 font-mono text-[11px] text-ink-2">{chip}</span>
            ))}
          </div>
        </article>
      </Reveal>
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
    <ol className="relative mt-8 grid gap-7">
      <span className="pointer-events-none absolute bottom-4 left-[17px] top-4 w-px bg-gradient-to-b from-mint via-orange/40 to-transparent" aria-hidden="true" />
      {steps.map(([title, text], i) => (
        <li key={title} className="relative grid grid-cols-[36px_1fr] items-start gap-4">
          <span className={cn('relative z-10 grid size-9 place-items-center rounded-xl border-2 border-ink font-mono text-[11.5px] font-medium', i === 1 ? 'bg-mint-bright' : 'bg-card')}>
            0{i + 1}
          </span>
          <div>
            <h3 className="mt-0.5 font-display text-[18px] font-semibold tracking-[-0.02em] text-ink">{title}</h3>
            <p className="mt-1.5 text-[14px] leading-[1.75] text-muted">{text}</p>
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
    <div className="overflow-hidden rounded-[22px] border-2 border-ink bg-card shadow-[8px_8px_0_#101513]">
      <div className="flex items-center justify-between gap-3 border-b-2 border-ink bg-ink px-5 py-4.5 text-paper">
        <div>
          <span className="mb-1 block font-mono text-[10px] uppercase tracking-[0.1em] text-mint-bright">跨仓交付记录</span>
          <strong className="font-display text-[20px] font-semibold tracking-[-0.02em] text-white">v2 · 待签收</strong>
        </div>
        <span className="whitespace-nowrap rounded-full border border-mint-bright/40 bg-mint-bright/10 px-2.5 py-1 font-mono text-[10.5px] text-mint-bright">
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
            <span className="font-mono text-[11px] text-dim">{k}</span>
            {mono ? (
              <code className="border-0 bg-transparent p-0 font-mono text-[11.5px] text-ink-2">{v}</code>
            ) : (
              <b className="font-medium text-ink">{v}</b>
            )}
          </div>
        ))}
      </div>
      <div className="grid gap-0.5 border-b border-line px-5 py-2">
        {files.map(([file, plus, minus]) => (
          <div key={file} className="flex items-center gap-2.5 py-1.5 font-mono text-[11.5px]">
            <code className="flex-1 truncate border-0 bg-transparent p-0 text-ink-2">{file}</code>
            <span className="font-medium text-mint">{plus}</span>
            <span className="text-orange">{minus}</span>
          </div>
        ))}
      </div>
      <div className="grid gap-2.5 border-b border-line px-5 py-4">
        {[
          ['联合测试', 'passed · 6 passed · 0 failed'],
          ['决定记录', 'dispatch_analysis → 契约对齐 → 返工 v1 → v2'],
        ].map(([k, v]) => (
          <div key={k} className="flex items-baseline gap-2.5 text-[12.5px]">
            <i className="size-2 shrink-0 self-center rounded-full bg-mint" />
            <span className="w-14 shrink-0 font-mono text-[11px] text-dim">{k}</span>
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

function FeatureList() {
  const items = [
    {
      icon: ShieldCheck,
      color: 'bg-mint-soft text-mint',
      tag: '权限与审计',
      title: '四档会话权限',
      text: '询问批准、接受编辑、替我批准、完全访问按会话设置。工具调用写进脱敏审计，Ctrl+I 跨会话待办审批，完全访问有明确提示。',
    },
    {
      icon: FileCode2,
      color: 'bg-blue-soft text-blue',
      tag: '编辑器与调试',
      title: 'Monaco + 外部 LSP',
      text: '接入本机语言服务器提供诊断、补全、悬停和跳转；测试面板识别 npm test、pytest、go test、cargo test，带 Node Inspector 调试。',
    },
    {
      icon: Terminal,
      color: 'bg-orange-soft text-orange',
      tag: '终端与浏览器',
      title: 'PTY、内嵌浏览器与 SSH',
      text: '真实 PTY 终端和 xterm；内嵌 Edge/Chrome 浏览器支持多标签与 Console；SSH 工作台基于系统 OpenSSH，支持远程文件、worktree 和端口转发。',
    },
    {
      icon: Clock,
      color: 'bg-violet-soft text-violet',
      tag: '自动化',
      title: 'RRULE、预检与重试',
      text: '自定义 RRULE 按 IANA 时区处理夏令时；运行前真实执行预检命令，失败按固定退避重试；应用关闭期间不会触发。',
    },
    {
      icon: Layers,
      color: 'bg-mint-soft text-mint',
      tag: '扩展',
      title: 'MCP、技能与 Orca 导入',
      text: '真实 MCP 客户端支持 stdio 与 HTTP，可同步工具、调用工具、读取资源和提示词；插件市场只收本地声明式插件；支持只读导入 Orca 配置。',
    },
    {
      icon: Monitor,
      color: 'bg-blue-soft text-blue',
      tag: '桌面与边界',
      title: '自带 Node 与 CLI 的桌面壳',
      text: 'Tauri 2 便携 ZIP / NSIS 安装包，内置 Node 与 matrix CLI。控制面只监听 127.0.0.1:4080，数据在本机 SQLite，密钥只用环境变量引用。',
    },
  ]
  return (
    <div className="mt-11 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((item, i) => (
        <Reveal key={item.title} delay={(i % 3) * 0.05}>
          <SpotlightCard className="lift flex h-full flex-col p-6">
            <div className="flex items-center justify-between">
              <span className={cn('grid size-10 place-items-center rounded-xl', item.color)}>
                <item.icon className="size-[19px]" />
              </span>
              <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-dim">0{i + 1} · {item.tag}</span>
            </div>
            <h3 className="mt-5 font-display text-[18.5px] font-semibold tracking-[-0.02em] text-ink">{item.title}</h3>
            <p className="mt-2 text-[13.5px] leading-[1.78] text-muted">{item.text}</p>
          </SpotlightCard>
        </Reveal>
      ))}
    </div>
  )
}

export default function App() {
  const [demoOpen, setDemoOpen] = useState(false)
  const [shot, setShot] = useState<TourItem | null>(null)

  return (
    <MotionConfig reducedMotion="user">
      <div id="top" className="min-h-screen overflow-x-clip bg-paper text-ink">
        <Navbar onPlayDemo={() => setDemoOpen(true)} />

        <main>
          {/* Hero */}
          <section className="relative overflow-hidden border-b border-line">
            <div className="pointer-events-none absolute inset-0 blueprint" aria-hidden="true" />
            <div className="pointer-events-none absolute -left-40 top-10 size-[420px] rounded-full bg-orange-soft/60 blur-3xl" aria-hidden="true" />
            <Container className="relative grid items-center gap-14 py-14 sm:py-20 lg:grid-cols-[1.04fr_0.96fr] lg:gap-10 lg:py-24">
              <div>
                <Reveal>
                  <Badge>
                    <i className="size-2 rounded-full bg-mint pulse-dot" />
                    0.2.0 候选版 · Windows x64 · 本地运行 · 源码公开
                  </Badge>
                </Reveal>
                <Reveal delay={0.05}>
                  <h1 className="mt-6 font-display text-[clamp(2.2rem,4.4vw,3.6rem)] font-bold leading-[1.1] tracking-[-0.04em] text-ink">
                    多项目协作，
                    <br />
                    <span className="block">难点在<span className="marker">判断</span>和<span className="marker marker-orange">分发</span>。</span>
                  </h1>
                </Reveal>
                <Reveal delay={0.1}>
                  <p className="mt-6 max-w-[560px] text-[16px] leading-[1.82] text-muted sm:text-[17px]">
                    Matrix Agent 是一个本地运行的<span className="font-medium text-ink">多项目协作工作台</span>。一个协作空间接入多个仓库：System One 模型辅助协调员做结构化判断——任务分诊、选仓、排序、风险与人工升级——再把任务分发给不同的 Agent 和隔离 worktree，用契约、联合测试与验收门收拢。
                  </p>
                </Reveal>
                <Reveal delay={0.15}>
                  <div className="mt-7 flex flex-wrap gap-3">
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
                <Reveal delay={0.2}>
                  <ul className="mt-7 flex flex-wrap gap-x-5 gap-y-2 border-t border-line pt-5 text-[12.5px] text-muted">
                    {['多项目协作空间', 'System One 辅助决策', '跨仓契约与隔离 worktree', '任务板 · 分发 · 验收门'].map((item) => (
                      <li key={item} className="inline-flex items-center gap-1.5">
                        <Check className="size-3.5 text-mint" strokeWidth={2.6} />
                        {item}
                      </li>
                    ))}
                  </ul>
                </Reveal>
              </div>
              <Reveal delay={0.12}>
                <HeroBoard />
              </Reveal>
            </Container>
          </section>

          {/* Engine marquee */}
          <div className="overflow-hidden border-b border-line bg-ink py-4 text-paper">
            <Marquee duration={42}>
              {ENGINES.map((engine) => (
                <span key={engine} className="mx-6 inline-flex shrink-0 items-center gap-2.5 font-mono text-[12px] text-paper/60">
                  <i className="size-1.5 rounded-full bg-mint-bright" />
                  {engine}
                </span>
              ))}
            </Marquee>
          </div>

          {/* Scheme */}
          <section id="scheme" className="relative py-24 sm:py-28">
            <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(680px_420px_at_6%_0%,rgba(123,232,207,0.22),transparent_65%)]" aria-hidden="true" />
            <Container className="relative">
              <Reveal className="max-w-[740px]">
                <Kicker>Core Scheme · 核心方案</Kicker>
                <h2 className="font-display text-[clamp(2.1rem,4vw,3.2rem)] font-semibold leading-[1.12] tracking-[-0.035em] text-ink">
                  多项目协作，
                  <br />
                  难点在判断和分发。
                </h2>
                <p className="mt-4 text-[16px] leading-[1.8] text-muted">
                  让模型写代码已经是基础能力。真正麻烦的是：一个任务该叫哪些仓库参与、先做什么、接口怎么对、谁在哪个工作树里干、什么时候该停下来问人。Matrix Agent 把 System One 判断、协调员编排、任务分发和验收门放进同一套流程。
                </p>
              </Reveal>
              <p className="sr-only">
                流程：任务进入空间 → System One 判断 → 协调员编排 → 分发与隔离执行 → 验收与交付
              </p>
              <Reveal className="mt-10">
                <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-line bg-card/70 px-4 py-3 font-mono text-[11px] text-ink-2 sm:gap-3">
                  {['任务进入空间', 'System One 判断', '协调员编排', '分发与隔离执行', '验收与交付'].map((step, i) => (
                    <span key={step} className="flex items-center gap-2 sm:gap-3">
                      <span className="flex items-center gap-1.5">
                        <span className="text-mint">0{i + 1}</span>
                        {step}
                      </span>
                      {i < 4 ? <ChevronRight className="size-3.5 text-dim" /> : null}
                    </span>
                  ))}
                </div>
              </Reveal>
              <SchemeMosaic />
            </Container>
          </section>

          {/* Demo dark band */}
          <section className="border-y border-ink bg-ink py-16 text-paper sm:py-20">
            <Container className="grid items-center gap-10 lg:grid-cols-[0.78fr_1.22fr] lg:gap-14">
              <Reveal>
                <Kicker light>16 秒操作演示</Kicker>
                <h2 className="font-display text-[clamp(1.9rem,3.4vw,2.6rem)] font-semibold leading-[1.15] tracking-[-0.03em] text-white">
                  先看它实际
                  <br />
                  长什么样。
                </h2>
                <p className="mt-4 text-[15px] leading-[1.8] text-paper/60">
                  真实界面录屏，使用隔离的演示数据：首页、Agents 引擎目录、模型、会话权限、供应商与 Bots。点击可放大播放。
                </p>
                <div className="mt-6 flex flex-wrap gap-3">
                  <Button variant="accent" onClick={() => setDemoOpen(true)}>
                    <Play className="size-4" />
                    放大播放
                  </Button>
                  <Button asChild variant="outlineLight">
                    <a href="#tour">看全部界面截图</a>
                  </Button>
                </div>
              </Reveal>
              <Reveal delay={0.08}>
                <div className="rounded-[18px] border border-white/15 bg-white/[0.04] p-2">
                  <div className="overflow-hidden rounded-[12px] border border-white/10">
                    <WindowBar title="Matrix Agent · 操作演示" right="16s 循环 · 演示数据" />
                    <DemoBlock />
                  </div>
                </div>
              </Reveal>
            </Container>
          </section>

          {/* System One */}
          <section id="system-one" className="relative overflow-hidden bg-ink py-24 text-paper sm:py-28">
            <div className="pointer-events-none absolute inset-0 opacity-[0.06]" style={{ backgroundImage: 'linear-gradient(#fff 1px, transparent 1px), linear-gradient(90deg, #fff 1px, transparent 1px)', backgroundSize: '56px 56px' }} aria-hidden="true" />
            <div className="pointer-events-none absolute -right-24 top-10 size-[420px] rounded-full bg-mint-bright/10 blur-3xl" aria-hidden="true" />
            <Container className="relative grid items-center gap-12 lg:grid-cols-[0.94fr_1.06fr] lg:gap-16">
              <Reveal>
                <Kicker light>System One 辅助决策与分发</Kicker>
                <h2 className="font-display text-[clamp(2.1rem,3.8vw,2.9rem)] font-semibold leading-[1.12] tracking-[-0.035em] text-white">
                  让 System One 模型，
                  <br />
                  给协调员当决策副手。
                </h2>
                <p className="mt-4 text-[16px] leading-[1.8] text-paper/60">
                  协调员要不断做小而具体的判断：任务先做哪个、哪些仓库参与、风险高不高、要不要升级人工、下一步是派发分析还是先澄清。Matrix Agent 把空间、任务、仓库和近期状态作为 <code className="rounded border border-white/15 bg-white/[0.06] px-1.5 py-0.5 font-mono text-[0.85em] text-paper/85">state</code> 交给 TypeSafe Jev 这类 System One 模型，一次返回多个带概率和置信度的结构化答案。
                </p>
                <ul className="mt-7 grid gap-3">
                  {[
                    ['任务分诊', '判断任务类型、优先级与是否需要拆解。'],
                    ['选仓与排序', '建议哪些成员仓库参与分析、先推进哪个任务。'],
                    ['分发建议', '给出下一步动作：派发只读分析 / 制定计划 / 澄清 / 转人工。'],
                    ['风险与升级', '用 noul / score 给出人工确认概率；低于阈值时交回规则或人工。'],
                  ].map(([title, text]) => (
                    <li key={title} className="relative pl-4 text-[14px] leading-[1.72] text-paper/75 before:absolute before:left-0 before:top-[9px] before:size-[5px] before:rounded-full before:bg-mint-bright">
                      <b className="font-semibold text-white">{title}</b>：{text}
                    </li>
                  ))}
                </ul>
                <p className="mt-7 border-t border-white/10 pt-4 text-[12.5px] leading-relaxed text-paper/40">
                  每次判断附带模型、概率和置信度并写入协调记录；不替代审批、权限、契约和验收门。
                </p>
              </Reveal>
              <Reveal delay={0.08}>
                <SystemOneConsole />
              </Reveal>
            </Container>
          </section>

          {/* Tour */}
          <section id="tour" className="relative border-b border-line py-24 sm:py-28">
            <Container>
              <Reveal className="mb-9 flex flex-wrap items-end justify-between gap-5">
                <div className="max-w-[700px]">
                  <Kicker>真实界面</Kicker>
                  <h2 className="font-display text-[clamp(2.1rem,4vw,3.1rem)] font-semibold leading-[1.12] tracking-[-0.035em] text-ink">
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
                <Tabs defaultValue="agents">
                  <TabsList className="flex-nowrap overflow-x-auto no-scrollbar sm:flex-wrap sm:overflow-visible">
                    {TOUR.map((item) => (
                      <TabsTrigger key={item.id} value={item.id} className="shrink-0">
                        <span className="font-mono text-[10px] opacity-55">{item.index}</span>
                        {item.title}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                  <div className="mt-5">
                    {TOUR.map((item) => (
                      <TabsContent key={item.id} value={item.id}>
                        <button
                          type="button"
                          onClick={() => setShot(item)}
                          aria-label={`放大查看${item.title}`}
                          className="group block w-full cursor-zoom-in overflow-hidden rounded-[20px] border border-ink/15 bg-card p-2 text-left shadow-[6px_6px_0_#101513] transition-shadow hover:shadow-[9px_9px_0_#101513]"
                        >
                          <div className="overflow-hidden rounded-[12px] border border-ink/10">
                            <WindowBar title={item.title} right="Matrix Agent · 演示数据" />
                            <img
                              src={item.src}
                              width={1600}
                              height={1000}
                              alt={item.title}
                              className="block aspect-[16/10] w-full bg-white object-cover object-left-top transition-transform duration-500 group-hover:scale-[1.012]"
                              loading="lazy"
                              decoding="async"
                            />
                          </div>
                        </button>
                        <p className="mt-4 min-h-[2.8em] text-[13.5px] leading-relaxed text-muted">{item.caption}</p>
                      </TabsContent>
                    ))}
                  </div>
                </Tabs>
              </Reveal>
            </Container>
          </section>

          {/* Workflow */}
          <section id="workflow" className="border-b border-line bg-paper-2 py-24 sm:py-28">
            <Container className="grid items-start gap-12 lg:grid-cols-[0.92fr_1.08fr] lg:gap-16">
              <Reveal>
                <Kicker>跨仓任务怎么走完</Kicker>
                <h2 className="font-display text-[clamp(2.1rem,3.8vw,2.8rem)] font-semibold leading-[1.12] tracking-[-0.035em] text-ink">
                  从空间里的一个任务，
                  <br />
                  到可以签收的交付。
                </h2>
                <p className="mt-4 text-[16px] leading-[1.8] text-muted">
                  System One 辅助判断，协调员编排计划与契约，多 Agent 在各自隔离 worktree 并行执行，最后用联合测试和门禁收口。
                </p>
                <WorkflowSteps />
              </Reveal>
              <Reveal delay={0.08} className="lg:sticky lg:top-24">
                <DeliveryCard />
              </Reveal>
            </Container>
          </section>

          {/* Supporting capabilities */}
          <section id="features" className="relative py-24 sm:py-28">
            <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(620px_420px_at_94%_10%,rgba(238,90,42,0.08),transparent_65%)]" aria-hidden="true" />
            <Container className="relative">
              <Reveal className="max-w-[720px]">
                <Kicker>配套能力</Kicker>
                <h2 className="font-display text-[clamp(2.1rem,4vw,3rem)] font-semibold leading-[1.12] tracking-[-0.035em] text-ink">
                  干活要用的工具，也都在手边。
                </h2>
                <p className="mt-3.5 text-[16px] leading-[1.8] text-muted">
                  协作空间、协调员和 Agent 会话需要的工具都在同一个桌面里，不用切到别的窗口。
                </p>
              </Reveal>
              <FeatureList />
            </Container>
          </section>

          {/* Fit */}
          <section id="fit" className="border-y border-line bg-paper-2 py-24 sm:py-28">
            <Container className="grid items-start gap-12 lg:grid-cols-[0.8fr_1.2fr] lg:gap-16">
              <Reveal>
                <Kicker>适用情况</Kicker>
                <h2 className="font-display text-[clamp(2.1rem,3.8vw,2.8rem)] font-semibold leading-[1.12] tracking-[-0.035em] text-ink">
                  它适合谁，
                  <br />
                  不适合谁。
                </h2>
                <p className="mt-4 text-[16px] leading-[1.8] text-muted">
                  项目还在 0.2.0 候选阶段，边界比较明确。下面这些情况供你判断。
                </p>
                <p className="mt-6 max-w-[430px] border-t border-line-strong pt-4 text-[12.5px] leading-relaxed text-dim">
                  外部引擎、模型与 System One 服务按各自条款使用；OpenCode Go、HTTP 模型和 System One 调用会消耗对应账号额度或配额。
                </p>
              </Reveal>
              <div className="grid gap-4 sm:grid-cols-2">
                <Reveal>
                  <article className="h-full rounded-[22px] border border-mint/30 bg-mint-soft p-6 sm:p-7">
                    <h3 className="mb-4 flex items-center gap-2 font-display text-[17px] font-semibold text-ink">
                      <span className="grid size-6 place-items-center rounded-full bg-mint text-white">
                        <Check className="size-3.5" strokeWidth={2.6} />
                      </span>
                      可能适合
                    </h3>
                    <ul className="grid gap-3 text-[13.5px] leading-[1.7] text-ink-2">
                      {[
                        '同时维护多个有关联的仓库，需要协调员判断哪些仓库参与、先后顺序和跨仓契约。',
                        '任务很多，需要快速的类型分诊、优先级排序、风险判断和下一步分发建议。',
                        '需要多 Agent 在各自隔离 worktree 并行执行，并且能保留交付记录和人工验收门。',
                        '本机已经装了 PI、DSH、OpenCode，或有自己的 OpenAI 兼容服务，并愿意接入 System One 模型辅助决策。',
                      ].map((li) => (
                        <li key={li} className="relative pl-4 before:absolute before:left-0 before:top-[8px] before:size-[5px] before:rounded-full before:bg-mint">
                          {li}
                        </li>
                      ))}
                    </ul>
                  </article>
                </Reveal>
                <Reveal delay={0.06}>
                  <article className="h-full rounded-[22px] border border-line bg-card p-6 sm:p-7">
                    <h3 className="mb-4 flex items-center gap-2 font-display text-[17px] font-semibold text-ink-2">
                      <span className="grid size-6 place-items-center rounded-full border border-ink/20 text-muted">
                        <X className="size-3.5" strokeWidth={2.4} />
                      </span>
                      可能不适合
                    </h3>
                    <ul className="grid gap-3 text-[13.5px] leading-[1.7] text-muted">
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
                  </article>
                </Reveal>
              </div>
            </Container>
          </section>

          {/* Quick start */}
          <section id="start" className="bg-ink py-24 text-paper sm:py-28">
            <Container className="grid items-center gap-12 lg:grid-cols-2 lg:gap-16">
              <Reveal>
                <Kicker light>开始使用</Kicker>
                <h2 className="font-display text-[clamp(2.1rem,3.8vw,2.9rem)] font-semibold leading-[1.12] tracking-[-0.035em] text-white">
                  下载就能用，
                  <br />
                  也可以从源码跑起来。
                </h2>
                <p className="mt-4 text-[16px] leading-[1.8] text-paper/60">
                  便携版解压到可写目录，双击 <code className="rounded border border-white/15 bg-white/[0.06] px-1.5 py-0.5 font-mono text-[0.85em] text-paper/85">Matrix Agent.exe</code>。需要 WebView2 Runtime 和本机 Git；Node 与 <code className="rounded border border-white/15 bg-white/[0.06] px-1.5 py-0.5 font-mono text-[0.85em] text-paper/85">matrix</code> CLI 已随包内置。
                </p>
                <div className="mt-7 flex flex-wrap gap-3">
                  <Button asChild size="lg" variant="accent" className="shimmer-btn">
                    <a href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">
                      下载 Windows 版
                      <Download className="size-4" />
                    </a>
                  </Button>
                  <Button asChild size="lg" variant="outlineLight">
                    <a href="https://github.com/h995466039/Matrix-Agent" target="_blank" rel="noreferrer">
                      查看源码
                    </a>
                  </Button>
                </div>
                <div className="mt-7 flex flex-wrap gap-x-5 gap-y-2 border-t border-white/10 pt-4 text-[12.5px] text-paper/50">
                  {[
                    ['用户指南', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/STUDIO_RELEASE.zh-CN.md'],
                    ['供应商与模型', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/STUDIO_QUICKSTART.zh-CN.md'],
                    ['matrix CLI', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/STUDIO_CLI.zh-CN.md'],
                    ['桌面版打包', 'https://github.com/h995466039/Matrix-Agent/blob/main/docs/DESKTOP_BUILD.md'],
                    ['README', 'https://github.com/h995466039/Matrix-Agent/blob/main/README.md'],
                  ].map(([label, href]) => (
                    <a key={label} href={href} target="_blank" rel="noreferrer" className="border-b border-white/20 pb-px transition-colors hover:border-mint-bright hover:text-mint-bright">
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
                    <span key="c" className="text-paper/35"># Node.js &gt;= 24.9.0，支持 git worktree</span>,
                    'npm install',
                    'npm run setup',
                    <span key="s">npm start <span className="text-paper/35">      # http://127.0.0.1:4080</span></span>,
                  ]}
                />
                <CodeBlock
                  id="cmd-build"
                  label="打包桌面版"
                  lines={[
                    <span key="c" className="text-paper/35"># 需要稳定版 Rust 与 WebView2</span>,
                    <span key="p">npm run desktop:portable <span className="text-paper/35">  # 便携 ZIP</span></span>,
                    <span key="b">npm run desktop:build <span className="text-paper/35">     # NSIS 安装包</span></span>,
                    'node bin/matrix.mjs --help',
                  ]}
                />
              </Reveal>
            </Container>

            <Container className="mt-20 border-t border-white/10 pt-14 text-center">
              <Reveal>
                <h2 className="font-display text-[clamp(1.9rem,3.4vw,2.6rem)] font-semibold tracking-[-0.03em] text-white">
                  想看代码或直接试用，都行。
                </h2>
                <p className="mx-auto mt-3 max-w-[560px] text-[15px] leading-[1.8] text-paper/55">
                  源码、测试、打包脚本和设计文档都在仓库里。0.2.0 候选版欢迎拿真实仓库试用，遇到问题可以直接提 Issue。
                </p>
                <div className="mt-6 flex flex-wrap justify-center gap-3">
                  <Button asChild size="lg" variant="accent" className="shimmer-btn">
                    <a href="https://github.com/h995466039/Matrix-Agent" target="_blank" rel="noreferrer">打开 GitHub 仓库</a>
                  </Button>
                  <Button asChild size="lg" variant="outlineLight">
                    <a href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">下载 Windows 版</a>
                  </Button>
                </div>
              </Reveal>
            </Container>
          </section>
        </main>

        <footer className="border-t border-white/10 bg-ink py-8 text-paper/45">
          <Container className="flex flex-wrap items-center gap-x-6 gap-y-3 text-[12.5px]">
            <span className="inline-flex items-center gap-2 text-paper/80">
              <img src="assets/mark.svg" width={22} height={22} alt="" className="rounded-md" />
              <b className="font-display text-white">Matrix Agent</b> · 0.2.0 候选版
            </span>
            <span className="min-w-[240px] flex-1">本地运行 · 源码公开 · 外部引擎与模型自备 · 安装包默认未签名</span>
            <div className="flex flex-col items-start gap-2 sm:items-end">
              <div className="flex flex-wrap gap-4">
                <a className="hover:text-paper" href="https://github.com/h995466039/Matrix-Agent" target="_blank" rel="noreferrer">GitHub</a>
                <a className="hover:text-paper" href="https://github.com/h995466039/Matrix-Agent/releases" target="_blank" rel="noreferrer">Releases</a>
                <a className="hover:text-paper" href="https://github.com/h995466039/Matrix-Agent/blob/main/README.md" target="_blank" rel="noreferrer">README</a>
                <a className="hover:text-paper" href="#top">回到顶部 ↑</a>
              </div>
              <span className="font-mono text-[10.5px] text-paper/30">Built with React · Tailwind CSS · Radix UI · Motion · Lucide · shadcn / Aceternity / Magic UI patterns (MIT)</span>
            </div>
          </Container>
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
                className="mt-4 block w-full rounded-xl border border-line bg-white"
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
                  <DialogDescription className="mt-1">{shot.caption}</DialogDescription>
                </div>
                <img className="mt-4 block max-h-[72vh] w-full rounded-xl border border-line bg-white object-contain" src={shot.src} alt={shot.title} />
              </div>
            ) : null}
          </DialogContent>
        </Dialog>
      </div>
    </MotionConfig>
  )
}
