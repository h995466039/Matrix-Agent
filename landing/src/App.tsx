import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { AnimatePresence, motion, useScroll, useTransform } from 'motion/react'
import {
  ArrowRight,
  ArrowUpRight,
  BrainCircuit,
  Check,
  Clock,
  Copy,
  CreditCard,
  Download,
  FileCode2,
  Layers,
  ListChecks,
  Maximize2,
  Menu,
  Monitor,
  Play,
  Server,
  ShieldCheck,
  Terminal,
  Workflow,
  X,
} from 'lucide-react'
import { Button } from './components/ui/button'
import { Badge } from './components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './components/ui/dialog'
import { Marquee } from './components/ui/marquee'
import { SpotlightCard } from './components/ui/spotlight-card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs'
import { cn } from './lib/utils'

const REPO = 'https://github.com/h995466039/Matrix-Agent'
const RELEASE = 'v0.2.0'
const DOCS = `${REPO}/blob/main/docs`

const NAV = [
  { href: '#scheme', label: '任务流' },
  { href: '#system-one', label: 'System One' },
  { href: '#workbench', label: '工作台' },
  { href: '#workflow', label: '执行与交付' },
  { href: '#tools', label: '工具' },
]

const ENGINES = [
  'System One · Laya Multilingual',
  'PI',
  'DeepSeek Harness',
  'OpenCode v2',
  'Claude Code',
  'Codex',
  'Gemini CLI',
  'OpenAI Chat Completions',
  'OpenAI Responses',
  'OpenCode Go',
  'System One · TypeSafe Jev',
]

type Shot = {
  id: string
  title: string
  desc: string
}

type GalleryProps = { onShot: (shot: Shot) => void }

const CHAT: Shot = {
  id: 'collaboration',
  title: '订单退款与进度追踪',
  desc: '对话右侧的协作图显示 Laya 的选仓建议、协调员的实际分发和每个步骤的执行状态。图中为三仓退款示例。',
}

const PLAN: Shot = {
  id: 'plan',
  title: '执行计划与授权范围',
  desc: '在计划里逐项核对目标仓库、依赖和写入范围，按版本授权执行。',
}

const SYSTEM_ONE_VIEWS = [
  {
    id: 'collab',
    title: '协作看板',
    heading: '按任务推荐空闲成员',
    desc: '展开未指派任务的建议，查看空闲成员的项目经验、能力和负载。点「按建议派发」预填收件人，核对后发送。',
    notes: [
      'Agent 回报后，逐项复核需求覆盖、验证证据和结果一致性。',
      '派发超时、连续失败两次，或执行中五分钟没有进展时，提醒会指向相应的任务。',
    ],
  },
  {
    id: 'system-one',
    title: '模型配置',
    heading: '为不同空间选择决策模型',
    desc: '在「设置 → 智能与模型 → System One」管理全局默认值，也可为单个空间选择自建 Laya、TypeSafe Jev 或兼容服务。',
    notes: [
      '辅助决策把建议交给协调员。仅观察会记录结果供对照。也可以按空间关闭。',
      '使用远端服务时，辅助和观察模式都会发送脱敏摘要，可能产生费用。',
    ],
  },
  {
    id: 'resources',
    title: '资源占用',
    heading: '查看本机推理的内存开销',
    desc: '点击窗口底栏查看 CPU、内存和显存。内置 Laya 使用 CPU 推理，启动时提示额外的内存开销，就绪后显示驻留内存。',
    notes: [
      '首次联网准备环境和权重。Windows x64 实测缓存约 1.4 GB，加载后额外占用约 1.6 GiB 内存。',
      '模型用量已计入整机内存。显存读数取决于驱动，Apple Silicon 使用统一内存。',
    ],
  },
]

const SHOTS: Shot[] = [
  { id: 'agents', title: 'Agents', desc: '查看本机引擎、可用能力和会话入口。' },
  { id: 'models', title: '模型', desc: '对照模型的上下文、图像支持和推理强度，选择对话目标。' },
  { id: 'providers', title: '供应商', desc: '连接 OpenAI 兼容服务，检查连接后探测并导入所需模型。' },
  { id: 'permissions', title: '会话权限', desc: '设置默认权限，也可在单个会话中调整工具审批方式。' },
  { id: 'orchestration', title: '编排', desc: '核对步骤与依赖，安排多个项目并行调查。' },
  { id: 'bots', title: 'Bots', desc: '为每个角色指定默认模型、工具、模板和运行策略。' },
  { id: 'library', title: '技能库', desc: '管理技能、MCP 连接与本地插件。' },
]

function ShotButton({ shot, onShot, priority = false }: GalleryProps & { shot: Shot; priority?: boolean }) {
  return (
    <button
      type="button"
      aria-label={`放大查看${shot.title}`}
      onClick={() => onShot(shot)}
      className="group relative block w-full cursor-zoom-in overflow-hidden rounded-xl border border-white/15 bg-bg-2 shadow-[0_32px_85px_-30px_#000] transition-colors hover:border-blue-light/70"
    >
      <img
        src={`assets/screenshots/${shot.id}.webp`}
        alt={shot.title}
        width={priority ? 2250 : undefined}
        height={priority ? 1473 : undefined}
        loading={priority ? 'eager' : 'lazy'}
        fetchPriority={priority ? 'high' : 'auto'}
        className="block w-full"
      />
      <span className="absolute top-3 right-3 rounded-full border border-white/25 bg-bg/90 p-2 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
        <Maximize2 className="size-4" />
      </span>
    </button>
  )
}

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
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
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
      className={cn('block aspect-[750/491] w-full bg-bg-2 object-contain', className)}
      muted
      loop
      playsInline
      preload="metadata"
      poster="assets/demo-poster.webp"
      aria-label="Matrix Agent 退款任务录屏"
    >
      <source src="assets/demo.webm" type="video/webm" />
    </video>
  )
}

const SECTION_IDS = ['scheme', 'system-one', 'workbench', 'workflow', 'tools', 'start']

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
            <a href="#start">
              下载桌面版
            </a>
          </Button>
          <button
            type="button"
            aria-label={open ? '关闭导航' : '打开导航'}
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
                <a href={`${REPO}/blob/main/README.md`} target="_blank" rel="noreferrer" className="rounded-lg px-3 py-2.5 hover:bg-white/[0.06]">
                  文档
                </a>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    onPlayDemo()
                  }}
                  className="rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-white/[0.06]"
                >
                  观看 16 秒录屏
                </button>
                <a
                  href="#start"
                  onClick={() => setOpen(false)}
                  className="mt-1 rounded-full bg-blue px-3 py-2.5 text-center font-semibold text-white transition-colors hover:bg-[#628cff]"
                >
                  下载桌面版
                </a>
              </Container>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </header>
  )
}

const FLOW = {
  matrix: {
    label: 'Matrix 协调员', icon: Workflow,
    detail: '先确定 WEB、API、PAY 三个成员和本轮目标。即使模型给出其他建议，协调员也要遵守已选范围和只读要求。',
  },
  advisor: {
    label: 'System One', icon: BrainCircuit,
    detail: '本机 Laya 建议三个仓库并行调查，并标出候选角色。协调员结合用户要求决定实际分发，模型离线或信心不足时沿用原有规则。',
  },
  web: {
    label: 'WEB', icon: Monitor,
    detail: '订单前端检查提交入口和状态展示。接口契约确定后接入退款进度，验证刷新页面后仍能读到最新状态。',
  },
  api: {
    label: 'API', icon: Server,
    detail: '订单服务检查申请与查询接口，明确退款单号、状态字段和重复提交的处理方式。对同一笔申请连续提交两次，应返回同一个退款单号。',
  },
  pay: {
    label: 'PAY', icon: CreditCard,
    detail: '支付中心检查回调处理逻辑，按支付流水去重。重放相同回调，核对到账金额和退款记录。',
  },
  plan: {
    label: '执行计划与验收', icon: ListChecks,
    detail: '协调员汇总调查并列出依赖。确认写入范围后按计划执行，交付时用重复提交、回调重放和页面刷新三项证据核对结果。',
  },
}

type FlowId = keyof typeof FLOW

function TaskFlow() {
  const [selected, setSelected] = useState<FlowId>('advisor')
  function node(id: FlowId, subtitle: string) {
    const { label, icon: Icon } = FLOW[id]
    return (
      <button type="button" className="task-node" aria-pressed={id === selected} aria-controls="task-detail" onClick={() => setSelected(id)}>
        <span className="inline-flex items-center gap-1.5 font-semibold text-white sm:gap-2"><Icon className="size-4 text-mint" />{label}</span>
        <span className="text-[11px] text-muted sm:text-xs">{subtitle}</span>
      </button>
    )
  }
  return (
    <section id="scheme" className="relative py-20 sm:py-24">
      <Container className="grid items-center gap-10 lg:grid-cols-[0.85fr_1.15fr] lg:gap-16">
        <Reveal>
          <Kicker className="text-blue-light">协作任务流</Kicker>
          <SectionTitle className="mt-4 text-balance">一笔退款，三个仓库</SectionTitle>
          <blockquote className="my-7 border-l-2 border-blue-light pl-5 text-[17px] leading-[1.85] text-ink-2">
            “订单详情页需要支持原路退款。请打通申请、进度查询和支付回调，保证重复提交只产生一笔退款。”
          </blockquote>
          <p className="text-[15px] leading-[1.9] text-muted">
            在协作空间选定项目，向 Matrix 发送工程任务。桌面对话的「详情 → 协作」会随实际分发绘制任务图，区分模型建议和各仓库正在做的工作。
          </p>
          <a className="mt-6 inline-flex items-center gap-1.5 text-sm font-medium text-blue-light hover:text-white" href="#workflow">
            查看计划与签收流程 <ArrowRight className="size-4" />
          </a>
        </Reveal>
        <Reveal className="min-w-0" delay={0.06}>
          <div className="overflow-hidden rounded-2xl border border-white/12 bg-panel shadow-2xl shadow-black/30">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 px-5 py-3.5 text-sm">
              <span className="font-medium text-ink-2">订单退款 · 分工示例</span>
              <span className="text-xs text-muted">点选节点查看职责</span>
            </div>
            <div role="group" aria-label="退款任务流" className="dot-grid flex flex-col items-center px-3 py-6 sm:px-8">
              {node('matrix', '任务范围')}
              <span aria-hidden="true" className="h-5 w-px bg-blue-light/60" />
              {node('advisor', 'Laya Multilingual')}
              <div className="task-branches">
                {node('web', '订单前端')}
                {node('api', '订单服务')}
                {node('pay', '支付中心')}
              </div>
              {node('plan', '确认依赖与写入范围')}
            </div>
            <div id="task-detail" aria-live="polite" aria-atomic="true" className="min-h-36 border-t border-white/8 bg-blue/5 px-5 py-4 text-sm leading-relaxed sm:min-h-32">
              <strong className="text-mint">{FLOW[selected].label}</strong>
              <p className="mt-1.5 text-ink-2">{FLOW[selected].detail}</p>
            </div>
          </div>
        </Reveal>
      </Container>
    </section>
  )
}

function SystemOneHighlight({ onShot }: GalleryProps) {
  return (
    <section id="system-one" className="relative overflow-hidden border-y border-white/8 bg-bg-2 py-20 sm:py-24">
      <div className="systemone-bg" style={{ backgroundImage: 'url(assets/ribbon-art.webp)' }} aria-hidden="true" />
      <Container className="relative">
        <Reveal>
          <Kicker className="text-mint">System One</Kicker>
          <SectionTitle className="mt-4 text-balance">从选择执行者到复核结果</SectionTitle>
          <p className="mt-5 max-w-[745px] text-[15.5px] leading-[1.85] text-ink-2">
            System One 默认使用本机 Laya Multilingual，团队任务按需启动，普通对话时待命。决策模型、对话模型和执行引擎可分别配置。
          </p>
        </Reveal>
        <Reveal className="mt-8">
          <Tabs defaultValue="collab">
            <TabsList aria-label="System One 功能" className="gap-1.5 sm:gap-3">
              {SYSTEM_ONE_VIEWS.map((view) => (
                <TabsTrigger className="px-3 focus-visible:ring-2 focus-visible:ring-blue-light sm:px-5" key={view.id} value={view.id}>
                  {view.title}
                </TabsTrigger>
              ))}
            </TabsList>
            {SYSTEM_ONE_VIEWS.map((view) => (
              <TabsContent key={view.id} value={view.id}>
                <div className="mt-7 grid min-w-0 items-start gap-7 lg:grid-cols-[0.82fr_1.18fr] lg:gap-14">
                  <div className="lg:pt-8">
                    <h3 className="text-xl font-semibold text-white">{view.heading}</h3>
                    <p className="mt-4 leading-[1.8] text-ink-2">{view.desc}</p>
                    <ul className="mt-5 grid gap-4 text-sm leading-[1.8] text-muted">
                      {view.notes.map((note) => (
                        <li key={note} className="flex gap-3"><Check className="mt-1 size-4 shrink-0 text-mint" />{note}</li>
                      ))}
                    </ul>
                    <a href={`${DOCS}/system-one/DESIGN.md`} className="mt-6 inline-flex items-center gap-1.5 text-sm text-blue-light hover:text-white" target="_blank" rel="noreferrer">
                      阅读 System One 设计 <ArrowUpRight className="size-4" />
                    </a>
                  </div>
                  <div className="grid aspect-[295/222] items-start">
                    <ShotButton shot={view} onShot={onShot} />
                  </div>
                </div>
              </TabsContent>
            ))}
          </Tabs>
        </Reveal>
      </Container>
    </section>
  )
}

function WorkbenchSection({ onShot, onPlayDemo }: GalleryProps & { onPlayDemo: () => void }) {
  return (
    <section id="workbench" className="relative overflow-hidden py-20 sm:py-24">
      <div className="section-orb-wrap" aria-hidden="true">
        <div className="glow-orb glow-orb-b -left-44 top-[18%]" />
        <div className="glow-orb glow-orb-a -right-40 top-[64%]" />
      </div>
      <Container className="relative">
        <Reveal className="grid items-center gap-8 lg:grid-cols-[0.75fr_1.25fr] lg:gap-14">
          <div>
            <Kicker className="text-blue-light">工作台录屏 · 16 秒</Kicker>
            <SectionTitle className="mt-4">跟进一条工程任务</SectionTitle>
            <p className="mt-5 text-[15.5px] leading-[1.85] text-ink-2">
              从右侧协作图查看 Laya 的建议，在计划页核对写入范围，再展开底栏查看主机用量，进入设置调整空间配置。
            </p>
            <Button className="mt-6" onClick={onPlayDemo}>
              <Play className="size-4" />放大播放
            </Button>
            <p className="mt-5 text-xs leading-relaxed text-muted">{RELEASE} 工作台实录，退款任务、模型结果和资源读数使用示例数据。</p>
          </div>
          <button type="button" className="beam overflow-hidden rounded-xl border border-white/10" aria-label="放大播放退款任务录屏" onClick={onPlayDemo}>
            <DemoVideo />
          </button>
        </Reveal>
        <Reveal className="mt-16 border-t border-white/10 pt-10">
          <h3 className="text-2xl font-semibold text-white">配置工作台</h3>
          <Tabs defaultValue="agents" className="mt-5">
            <TabsList aria-label="工作台界面">
              {SHOTS.map((shot) => (
                <TabsTrigger className="px-3 focus-visible:ring-2 focus-visible:ring-blue-light sm:px-4" key={shot.id} value={shot.id}>
                  {shot.title}
                </TabsTrigger>
              ))}
            </TabsList>
            {SHOTS.map((shot) => (
              <TabsContent key={shot.id} value={shot.id}>
                <div className="mt-6 grid items-start gap-6 lg:grid-cols-[0.75fr_1.25fr] lg:gap-14">
                  <div className="lg:pt-6">
                    <h4 className="text-lg font-semibold text-white">{shot.title}</h4>
                    <p className="mt-3 text-[15px] leading-[1.8] text-muted">{shot.desc}</p>
                    <button type="button" className="mt-4 inline-flex items-center gap-1.5 text-sm text-blue-light hover:text-white" onClick={() => onShot(shot)}>
                      查看大图 <Maximize2 className="size-3.5" />
                    </button>
                  </div>
                  <div className="aspect-[16/10]"><ShotButton shot={shot} onShot={onShot} /></div>
                </div>
              </TabsContent>
            ))}
          </Tabs>
        </Reveal>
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
      text: '为每个会话选择权限，按 Ctrl+I 集中处理待办。审批时可核对工具的操作目录，调用记录经过脱敏。',
    },
    {
      icon: FileCode2,
      tag: 'EDITOR',
      title: '工作树与编辑器',
      text: '在工作树里开始或打开关联会话。Monaco、终端和工具使用绑定目录，切换时保留草稿，磁盘文件变化时提示冲突。',
    },
    {
      icon: Terminal,
      tag: 'TERMINAL',
      title: '终端、浏览器与 SSH',
      text: '内置 PTY 终端和多标签浏览器，可查看 Console、Network。通过 OpenSSH 管理远程文件、工作树和端口转发。',
    },
    {
      icon: Clock,
      tag: 'AUTOMATION',
      title: '定时任务与后台调度',
      text: '按时区编排任务，配置重试和 SSH 派发审批。开启常驻守护后，退出桌面也能继续调度。',
    },
    {
      icon: Layers,
      tag: 'EXTENSIONS',
      title: 'MCP、技能与 Orca 导入',
      text: '用 stdio 或 HTTP 接入 MCP 工具、资源和提示词。管理本地技能与插件，也可以从 Orca 只读导入配置和会话。',
    },
    {
      icon: Monitor,
      tag: 'DESKTOP',
      title: '桌面与命令行',
      text: 'Windows 和 macOS 桌面版内置 matrix CLI。命令行和桌面共用本机控制面，项目和任务记录保存在本机 SQLite。',
    },
  ]
  return (
    <section id="tools" className="relative border-t border-white/8 bg-[#080b14] py-24 sm:py-28">
      <Container>
        <Reveal className="max-w-[760px]">
          <Kicker className="text-gold/90">Developer Experience</Kicker>
          <SectionTitle className="mt-2">围绕会话的开发工具</SectionTitle>
          <p className="mt-4 text-[15.5px] leading-[1.8] text-muted">
            从工作树进入会话，在同一处检查文件、执行命令、处理审批和跟踪后台任务。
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

function WorkflowSection({ onShot }: GalleryProps) {
  const steps = [
    ['先调查，明确接口契约', '三个仓库并行做只读调查，约定退款单号、状态字段和重复回调的处理方式。'],
    ['核对计划，按版本授权', '查看前置依赖、目标仓库、读写范围和验收条件。计划变化后按新版本重新核对。'],
    ['在独立工作树执行', 'API 实现申请和查询接口，PAY 处理回调去重，WEB 按契约展示进度。工作树失效时，对应操作会停止。'],
    ['对照证据签收', '联调核对重复提交、回调重放和页面刷新。交付修订保留 Diff、验证结果和决定记录。签收冻结本次记录，合并与推送由你另行决定。'],
  ]
  return (
    <section id="workflow" className="border-t border-white/8 py-20 sm:py-24">
      <Container className="grid items-center gap-10 lg:grid-cols-[0.8fr_1.2fr] lg:gap-16">
        <Reveal>
          <Kicker className="text-mint">执行与交付</Kicker>
          <SectionTitle className="mt-4">从只读调查到签收</SectionTitle>
          <ol className="mt-9 space-y-7 border-l border-blue-light/35 pl-6">
            {steps.map(([title, text]) => (
              <li key={title} className="relative">
                <i className="absolute top-2 -left-[29px] size-[9px] rounded-full bg-blue-light shadow-[0_0_12px_#4f7cff]" />
                <h3 className="text-[17px] font-semibold text-white">{title}</h3>
                <p className="mt-1.5 text-sm leading-[1.8] text-muted">{text}</p>
              </li>
            ))}
          </ol>
        </Reveal>
        <Reveal className="aspect-[750/491]" delay={0.07}>
          <ShotButton shot={PLAN} onShot={onShot} />
        </Reveal>
      </Container>
    </section>
  )
}

const DOWNLOADS = [
  { platform: 'Windows x64', format: '安装程序', asset: 'Matrix.Agent_0.2.0_x64-setup.exe' },
  { platform: 'Windows x64', format: '便携 ZIP', asset: 'Matrix-Agent_0.2.0_x64-portable.zip' },
  { platform: 'macOS · Apple Silicon', format: 'DMG', asset: 'Matrix.Agent_0.2.0_aarch64.dmg' },
  { platform: 'macOS · Intel', format: 'DMG', asset: 'Matrix.Agent_0.2.0_x64.dmg' },
]

function GetStarted() {
  return (
    <section id="start" className="relative overflow-hidden border-t border-white/8 py-20 sm:py-24">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(820px_500px_at_78%_30%,rgba(79,124,255,0.14),transparent_68%)]" aria-hidden="true" />
      <Container className="relative">
        <Reveal>
          <Kicker className="text-blue-light">下载与安装</Kicker>
          <SectionTitle className="mt-4">开始使用 Matrix Agent</SectionTitle>
        </Reveal>
        <div className="mt-10 grid gap-12 lg:grid-cols-2 lg:gap-16">
          <Reveal className="min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-xl font-semibold">桌面版 {RELEASE}</h3>
              <a className="inline-flex items-center gap-1.5 text-sm text-blue-light hover:text-white" href={`${REPO}/releases/tag/${RELEASE}`} target="_blank" rel="noreferrer">
                发行说明与 SHA-256 <ArrowUpRight className="size-4" />
              </a>
            </div>
            <ul className="my-5 divide-y divide-white/10 overflow-hidden rounded-2xl border border-white/12 bg-panel">
              {DOWNLOADS.map(({ platform, format, asset }) => (
                <li key={asset}>
                  <a className="flex flex-wrap items-center justify-between gap-2 px-4 py-4 text-sm transition-colors hover:bg-blue/10 focus-visible:-outline-offset-2 sm:px-5 sm:text-base" href={`${REPO}/releases/download/${RELEASE}/${asset}`}>
                    <span className="font-medium text-ink-2">{platform}</span>
                    <span className="flex items-center gap-2 text-sm text-blue-light">{format}<Download className="size-4" /></span>
                  </a>
                </li>
              ))}
            </ul>
            <p className="text-sm leading-[1.8] text-muted">
              Windows 10 / 11 需要 WebView2，便携版解压后启动 Matrix Agent.exe。macOS 13.5 及以上按芯片选择 DMG。桌面版内置 Node.js 和 matrix CLI，使用工作树需安装 Git。
            </p>
            <p className="mt-3 text-xs leading-[1.7] text-muted">Windows 构建未签名。macOS 使用临时签名，未经公证。</p>
          </Reveal>
          <Reveal className="min-w-0" delay={0.08}>
            <h3 className="text-xl font-semibold">从源码运行</h3>
            <div className="mt-5">
              <CodeBlock id="cmd-source" label="Node.js 24.9+ · Git" lines={[
                `git clone ${REPO}.git`,
                'cd Matrix-Agent',
                'npm install',
                'npm run setup',
                'npm start',
              ]} />
            </div>
            <p className="mt-4 text-sm leading-[1.8] text-muted">
              首次启动自动构建，在浏览器打开 <code className="select-text text-ink-2">http://127.0.0.1:4080</code>。打包桌面版还需要 Rust 和对应平台的构建工具。
            </p>
            <div className="mt-5 flex flex-wrap gap-x-5 gap-y-3 text-sm text-blue-light">
              {[
                ['README', `${REPO}/blob/main/README.md`],
                ['模型接入', `${DOCS}/STUDIO_QUICKSTART.zh-CN.md`],
                ['桌面打包', `${DOCS}/DESKTOP_BUILD.md`],
                ['matrix CLI', `${DOCS}/STUDIO_CLI.zh-CN.md`],
              ].map(([label, href]) => (
                <a key={label} href={href} target="_blank" rel="noreferrer" className="hover:text-white">{label}</a>
              ))}
            </div>
          </Reveal>
        </div>
        <div id="fit" className="mt-12 grid gap-7 border-t border-white/10 pt-9 md:grid-cols-3">
          {[
            ['普通对话', '默认的 DeepSeek V4.1 Flash 需要在本机启动 Magpie 代理。也可登录 OpenCode Go，或到「设置 → 智能与模型 → 供应商」接入自己的模型。'],
            ['工程任务', '先配置 PI、DSH 或满足只读隔离要求的 OpenCode v2。添加 Git 项目，选好仓库，向 Matrix 发送工程任务。'],
            ['本机决策', '首次需要判断时自动准备 Laya，期间协调员继续处理任务。也可到「设置 → 智能与模型 → System One」点击「检查连接」提前加载。'],
          ].map(([title, text]) => (
            <div key={title}>
              <h3 className="font-semibold text-ink-2">{title}</h3>
              <p className="mt-2 text-sm leading-[1.8] text-muted">{text}</p>
            </div>
          ))}
        </div>
      </Container>
    </section>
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

  // Links from the README can arrive before React has mounted the target section.
  useEffect(() => {
    const target = document.getElementById(window.location.hash.slice(1))
    target?.scrollIntoView({ behavior: 'instant' })
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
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
            className="relative flex min-h-[min(88svh,840px)] flex-col justify-center overflow-hidden pt-30 pb-18 sm:pt-36 sm:pb-24"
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

            <Container className="relative z-10 grid items-center gap-12 text-center lg:grid-cols-[0.8fr_1.2fr] lg:gap-10 lg:text-left">
              <div className="min-w-0">
                <Reveal>
                  <Badge className="border-white/15 bg-[#081021]/65 text-ink-2">
                    <i className="pulse-soft size-1.5 rounded-full bg-mint" />
                    {RELEASE} · Windows / macOS
                  </Badge>
                </Reveal>
                <Reveal delay={0.05}>
                  <h1 className="hero-title-grad font-display text-[clamp(2.7rem,10vw,5.8rem)] font-bold leading-[1.08] tracking-[-0.055em] lg:text-[clamp(3.8rem,5.85vw,4.75rem)]">
                    Matrix Agent
                  </h1>
                  <p className="mt-5 text-[clamp(1.15rem,3vw,1.75rem)] font-semibold tracking-tight text-white lg:text-[clamp(1.25rem,2.05vw,1.65rem)]">
                    让多个 Agent 协作完成跨仓任务
                  </p>
                  <p className="mx-auto mt-4 max-w-[550px] text-pretty text-[15px] leading-[1.85] text-ink-2 lg:mx-0 lg:text-base">
                    <span className="whitespace-nowrap">System One</span> 默认用本机 Laya 辅助选仓和分工。协调员把任务交给各仓库的 Agent，你可以在同一张图里查看进度、依赖和验收证据。
                  </p>
                </Reveal>
                <Reveal delay={0.12}>
                  <div className="mt-8 flex flex-wrap items-center justify-center gap-3 lg:justify-start">
                    <Button asChild size="lg" className="shimmer-btn breathing-glow px-4 sm:px-6">
                      <a href="#start"><Download className="size-4" />下载桌面版</a>
                    </Button>
                    <Button size="lg" className="px-4 sm:px-6" variant="glass" onClick={() => setDemoOpen(true)}>
                      <Play className="size-4" />观看 16 秒录屏
                    </Button>
                  </div>
                </Reveal>
              </div>
              <Reveal delay={0.12} y={20} className="relative min-w-0">
                <div className="beam systemone-content-glow rounded-xl">
                  <ShotButton shot={CHAT} onShot={setShot} priority />
                </div>
              </Reveal>
            </Container>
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

          <TaskFlow />
          <SystemOneHighlight onShot={setShot} />
          <WorkbenchSection onShot={setShot} onPlayDemo={() => setDemoOpen(true)} />
          <WorkflowSection onShot={setShot} />
          <ToolsSection />
          <GetStarted />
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
                Matrix Agent {RELEASE} · Windows / macOS
              </p>
              <p className="font-mono text-[10px] leading-relaxed text-white/20">
                Built with React · Tailwind CSS · Radix UI / shadcn-style components · Motion · Lucide · Magic UI / Aceternity UI inspired patterns (MIT)
              </p>
            </Container>
          </Reveal>
        </footer>

        <Dialog open={demoOpen} onOpenChange={setDemoOpen}>
          <DialogContent className="overflow-y-auto">
            <div className="p-4 sm:p-5">
              <div className="pr-10">
                <DialogTitle>订单退款任务 · 16 秒录屏</DialogTitle>
                <DialogDescription className="mt-1">
                  查看分工建议、执行计划、主机资源和 System One 配置。录屏中的任务、模型结果和资源读数为示例数据。
                </DialogDescription>
              </div>
              <video
                className="mt-4 block max-h-[70vh] w-full rounded-xl border border-white/10 bg-bg-2"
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
          <DialogContent className="overflow-y-auto">
            {shot ? (
              <div className="p-4 sm:p-5">
                <div className="pr-10">
                  <DialogTitle>{shot.title}</DialogTitle>
                  <DialogDescription className="mt-1">{shot.desc}</DialogDescription>
                </div>
                <a href={`assets/screenshots/${shot.id}.webp`} target="_blank" rel="noreferrer" aria-label="在新标签页查看原图" className="mt-4 block cursor-zoom-in">
                  <img className="block max-h-[72vh] w-full rounded-xl border border-white/10 bg-bg-2 object-contain" src={`assets/screenshots/${shot.id}.webp`} alt={shot.title} />
                </a>
              </div>
            ) : null}
          </DialogContent>
        </Dialog>
      </div>
  )
}
