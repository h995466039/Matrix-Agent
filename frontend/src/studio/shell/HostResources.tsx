import { useEffect, useState } from 'react'
import { Activity, BrainCircuit, CircleAlert, LoaderCircle } from 'lucide-react'
import { formatBytes } from '../browser/workspaceBrowserModel'
import { studioEventSource } from '../events'
import { getHostResources, systemOneReasons, type ResourceSnapshot } from '../system-one'
import { preserveComposerFocus } from './utils'
import './host-resources.css'

function useResources() {
  const [snapshot, setSnapshot] = useState<ResourceSnapshot | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let timer: number | undefined
    let controller: AbortController | null = null
    function stop() {
      window.clearTimeout(timer)
      controller?.abort()
      controller = null
    }
    async function refresh() {
      if (document.hidden || controller) return
      window.clearTimeout(timer)
      controller = new AbortController()
      const { signal } = controller
      let interval = 2000
      try {
        const data = await getHostResources(AbortSignal.any([signal, AbortSignal.timeout(6000)]))
        if (signal.aborted) return
        setSnapshot(data)
        setFailed(false)
        if (data.laya.status === 'starting' || data.laya.status === 'installing') interval = 1000
      } catch {
        if (signal.aborted) return
        setFailed(true)
        setSnapshot(null)
        interval = 6000
      }
      controller = null
      timer = window.setTimeout(refresh, interval)
    }
    const onVisibility = () => document.hidden ? stop() : void refresh()
    const unsubscribe = studioEventSource.subscribe((frame) => {
      if (frame.payload.status === 'pending' || frame.type === 'studio.system_one.settings') void refresh()
    }, { prefixes: ['studio.system_one.'] })
    document.addEventListener('visibilitychange', onVisibility)
    void refresh()
    return () => {
      stop()
      unsubscribe()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
  return { snapshot, failed }
}

type MemoryUsage = ResourceSnapshot['memory']

function memoryPercent(memory?: MemoryUsage | null) {
  return memory?.totalBytes ? Math.round(memory.usedBytes / memory.totalBytes * 100) : null
}

function memoryLabel(memory?: MemoryUsage | null) {
  if (!memory) return ''
  const used = formatBytes(memory.usedBytes)
  return memory.totalBytes ? used + ' / ' + formatBytes(memory.totalBytes) : used + ' 已用'
}

function percentLabel(value?: number | null) {
  return value == null ? '—' : value + '%'
}

function UsageRow({ name, value, detail }: { name: string; value?: number | null; detail?: string }) {
  return (
    <div className="host-usage-row">
      <span>{name}</span>
      <small>{detail}</small>
      <strong>{percentLabel(value)}</strong>
      {value != null && <span className="host-meter"><span style={{ width: value + '%' }} /></span>}
    </div>
  )
}

export default function HostResources() {
  const { snapshot, failed } = useResources()
  const cpu = snapshot?.cpuPercent
  const memory = memoryPercent(snapshot?.memory)
  const vram = memoryPercent(snapshot?.vram)
  const unavailable = snapshot?.unifiedMemory ? '与系统共享统一内存' : '暂时无法读取专用显存用量'
  const runtime = snapshot?.laya
  const busy = runtime?.status === 'starting' || runtime?.status === 'installing'
  const Icon = busy ? LoaderCircle : runtime?.status === 'failed' ? CircleAlert : BrainCircuit
  const memoryUsage = runtime?.rssBytes ? formatBytes(runtime.rssBytes) : null
  const modelLabel = runtime && {
    idle: '',
    installing: '安装中',
    starting: '启动中',
    ready: memoryUsage ? '内存 ' + memoryUsage : '已占用内存',
    failed: runtime.reason === 'runtime_exited' ? '已退出' : '启动失败',
  }[runtime.status]
  const vramLabel = snapshot?.vram && vram == null ? formatBytes(snapshot.vram.usedBytes) : percentLabel(vram)

  return (
    <div className="host-usage">
      <button type="button" className="host-summary" popoverTarget="host-details" title="查看运行主机资源占用"
        onMouseDown={preserveComposerFocus}>
        <span>CPU <b>{percentLabel(cpu)}</b></span>
        <span>内存 <b>{percentLabel(memory)}</b></span>
        <span>显存 <b>{vramLabel}</b></span>
        {modelLabel && (
          <span className="host-model" data-runtime={runtime?.status} role="status">
            <Icon size={13} aria-hidden="true" />Laya {modelLabel}
            {busy && <span className="host-memory-hint">· 载入后将额外占用内存</span>}
          </span>
        )}
      </button>
      <section id="host-details" aria-label="运行主机资源" popover="auto">
        <h3><Activity size={15} aria-hidden="true" />运行主机资源</h3>
        {snapshot ? (
          <>
            <UsageRow name="CPU" value={cpu} detail={cpu == null ? '暂时无法读取' : '全部逻辑核心'} />
            <UsageRow name="内存" value={memory} detail={memoryLabel(snapshot.memory)} />
            <UsageRow name="显存" value={vram} detail={memoryLabel(snapshot.vram) || unavailable} />
            {modelLabel && (
              <p className="host-runtime-detail">
                <strong>本机 Laya · {modelLabel}</strong>
                {busy && '模型载入后会额外占用主机内存。'}
                {runtime?.status === 'ready' && '已计入整机内存用量。此模型使用 CPU 推理。'}
                {runtime?.status === 'failed' && (systemOneReasons[runtime.reason ?? ''] || '请检查本机模型设置。')}
              </p>
            )}
          </>
        ) : <p>{failed ? '暂时无法读取主机用量，正在重试。' : '正在采样…'}</p>}
      </section>
    </div>
  )
}
