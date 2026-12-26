import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { getHarnessDescriptors, probeHarnesses } from '../../../api'
import type { HarnessConfig, HarnessDescriptor } from '../../../types'

export type EngineHarness = 'PI' | 'DSH' | 'OPENCODE'
export type EngineAvailabilityState = 'available' | 'unavailable' | 'unknown'

export interface EngineProbeStatus {
  state: EngineAvailabilityState
  reason: string
  version: string
  checkedAt: string
  loading: boolean
}

export const ENGINE_HARNESSES: EngineHarness[] = ['PI', 'DSH', 'OPENCODE']

function initialStatuses(): Record<EngineHarness, EngineProbeStatus> {
  return {
    PI: { state: 'unknown', reason: '', version: '', checkedAt: '', loading: true },
    DSH: { state: 'unknown', reason: '', version: '', checkedAt: '', loading: true },
    OPENCODE: { state: 'unknown', reason: '', version: '', checkedAt: '', loading: true },
  }
}

function statusFromDescriptor(descriptor?: HarnessDescriptor): EngineProbeStatus {
  if (!descriptor) {
    return { state: 'unknown', reason: '', version: '', checkedAt: '', loading: false }
  }
  const probeState = descriptor.probe?.state
  let state: EngineAvailabilityState =
    probeState === 'ok' ? 'available' : probeState === 'failed' ? 'unavailable' : 'unknown'
  let reason =
    state === 'unavailable'
      ? descriptor.probe?.reason || '后端探测未找到可用的本机 CLI。'
      : state === 'available'
        ? ''
        : descriptor.probe?.reason || ''
  if (
    descriptor.harness === 'OPENCODE' &&
    state === 'available' &&
    descriptor.capabilities?.enforcedReadOnly !== 'supported'
  ) {
    state = 'unavailable'
    reason = 'OpenCode 只读隔离未验证：需要 OpenCode v2 CLI 且探测通过。'
  }
  return {
    state,
    reason,
    version: typeof descriptor.version === 'string' ? descriptor.version : '',
    checkedAt: typeof descriptor.probe?.checkedAt === 'string' ? descriptor.probe.checkedAt : '',
    loading: false,
  }
}

type ProbedHarnessConfig = HarnessConfig & {
  version?: string
  probeError?: string
}

function statusFromProbeConfig(config?: ProbedHarnessConfig | null): EngineProbeStatus {
  if (!config) {
    return { state: 'unknown', reason: '', version: '', checkedAt: '', loading: false }
  }
  const checkedAt = typeof config.lastProbeAt === 'string' ? config.lastProbeAt : ''
  const probeError =
    typeof config.probeError === 'string' && config.probeError.trim()
      ? config.probeError.trim()
      : ''
  if (config.enabled === false) {
    return {
      state: 'unavailable',
      reason: '该引擎已在平台配置中禁用。',
      version: config.version ?? '',
      checkedAt,
      loading: false,
    }
  }
  if (config.status === 'online' || config.status === 'degraded') {
    return {
      state: 'available',
      reason: config.status === 'degraded' ? probeError : '',
      version: config.version ?? '',
      checkedAt,
      loading: false,
    }
  }
  if (config.status === 'offline' && checkedAt) {
    return {
      state: 'unavailable',
      reason: probeError || '后端探测未找到可用的本机 CLI。',
      version: config.version ?? '',
      checkedAt,
      loading: false,
    }
  }
  return {
    state: 'unknown',
    reason: probeError,
    version: config.version ?? '',
    checkedAt,
    loading: false,
  }
}

/**
 * Reuse the backend's real capability handshake (GET /api/v1/harnesses) for the
 * three local CLI engines. Explicit refresh runs the real probe service
 * (POST /api/v1/harnesses/probe) so persisted target availability can be
 * refreshed without restarting the app. A request failure or missing result is
 * reported as `unknown`, never as unavailable/disabled.
 */
export function useEngineProbeStatuses(options?: {
  onProbed?: () => void | Promise<void>
}): {
  statuses: Record<EngineHarness, EngineProbeStatus>
  loading: boolean
  refresh: () => Promise<void>
} {
  const [statuses, setStatuses] = useState<Record<EngineHarness, EngineProbeStatus>>(
    initialStatuses,
  )
  const [loading, setLoading] = useState(true)
  const onProbedRef = useRef(options?.onProbed)
  useEffect(() => {
    onProbedRef.current = options?.onProbed
  }, [options?.onProbed])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    getHarnessDescriptors()
      .then((result) => {
        if (cancelled) return
        const items = Array.isArray(result?.items) ? result.items : []
        const next = initialStatuses()
        for (const harness of ENGINE_HARNESSES) {
          next[harness] = statusFromDescriptor(
            items.find((item) => item.harness === harness),
          )
        }
        setStatuses(next)
      })
      .catch(() => {
        if (cancelled) return
        // Unknown probe state must not be presented as a missing/disabled engine.
        const unknown: EngineProbeStatus = {
          state: 'unknown',
          reason: '未能读取后端引擎探测状态。',
          version: '',
          checkedAt: '',
          loading: false,
        }
        setStatuses({
          PI: unknown,
          DSH: unknown,
          OPENCODE: unknown,
        })
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const payload = await probeHarnesses()
      const harnesses: ProbedHarnessConfig[] = Array.isArray(
        (payload as { harnesses?: unknown }).harnesses,
      )
        ? ((payload as { harnesses: ProbedHarnessConfig[] }).harnesses)
        : 'harness' in payload && payload.harness
          ? [payload.harness as ProbedHarnessConfig]
          : []
      const descriptors = await getHarnessDescriptors(true).catch(() => null)
      const next = initialStatuses()
      for (const harness of ENGINE_HARNESSES) {
        const descriptor = descriptors?.items?.find((item) => item.harness === harness)
        next[harness] = descriptor
          ? statusFromDescriptor(descriptor)
          : statusFromProbeConfig(harnesses.find((item) => item.harness === harness))
      }
      setStatuses(next)
      await onProbedRef.current?.()
    } catch {
      const unknown: EngineProbeStatus = {
        state: 'unknown',
        reason: '重新探测失败；未知状态不会判定为不可用。',
        version: '',
        checkedAt: '',
        loading: false,
      }
      setStatuses({
        PI: unknown,
        DSH: unknown,
        OPENCODE: unknown,
      })
    } finally {
      setLoading(false)
    }
  }, [])

  return { statuses, loading, refresh }
}

export function engineStatusLabel(status: EngineProbeStatus | undefined, loading = false): string {
  if (!status || status.loading || loading) return '探测中'
  if (status.state === 'available') return '已探测可用'
  if (status.state === 'unavailable') return '不可用'
  return '状态未知（未判定为不可用）'
}

export function OpenCodeGoGuide({ cliDetected }: { cliDetected: boolean | null }) {
  const cliStatus =
    cliDetected === true
      ? '已检测到本机 OpenCode CLI（仅表示 PATH 中存在可执行文件，不验证登录状态或额度）'
      : cliDetected === false
        ? '未检测到本机 OpenCode CLI（本机 PATH 中找不到 opencode），当前模型目录不显示 OpenCode Go 固定模型'
        : 'OpenCode CLI 检测状态未知（不会据此判定为不可用）'
  const statusLabel =
    cliDetected === true ? '已检测到本机 CLI' : cliDetected === false ? '未检测到本机 CLI' : '检测状态未知'
  const statusTone = cliDetected === true ? 'ok' : cliDetected === false ? 'warn' : 'muted'
  return (
    <details
      className="pp-guide"
      role="note"
      aria-label="OpenCode Go 安装、登录与 PATH 指引"
      data-opencode-go-guide="true"
    >
      <summary className="pp-guide-summary">
        <span className="pp-guide-title">OpenCode Go 安装与登录</span>
        <span className="pp-guide-meta">内置本机登录来源 · 不计入 HTTP 供应商列表</span>
        <span className={`pp-guide-state pp-guide-state--${statusTone}`}>{statusLabel}</span>
        <ChevronDown size={14} className="pp-guide-chevron" aria-hidden="true" />
      </summary>
      <div className="pp-guide-body">
        <p className="pp-guide-status page-inline-note" role="status">
          {cliStatus}。{cliDetected === false
            ? '安装、登录并重启 Matrix Studio 后，固定模型才会重新出现在「模型」页和会话选择器中。'
            : cliDetected === true
              ? '模型出现不代表已登录或额度可用；发送失败时请展开下方步骤检查安装、登录与 PATH。'
              : '请展开下方步骤确认本机 CLI 与 PATH，然后重启 Matrix Studio。'}
        </p>
        <div className="pp-line">
          <span className="pp-key">与 HTTP 供应商区分</span>
          <div className="flex">
            HTTP 供应商在「供应商」页配置 OpenAI 兼容（Chat Completions）或 OpenAI Responses 服务地址（base URL），按需用{' '}
            <code>env:MATRIX_STUDIO_KEY_&lt;NAME&gt;</code> 环境变量引用凭据，再测试连接、探测并导入模型。
            OpenCode Go 不在此列表、不填写服务地址或 API Key，也不需要 MATRIX_STUDIO_KEY_* 变量；它复用本机
            OpenCode CLI 登录调用云端，发送时消耗你本人 OpenCode Go 账号额度。
          </div>
        </div>
        <div className="pp-line">
          <span className="pp-key">安装 / 登录 / PATH</span>
          <div className="stack flex">
            <ol className="pp-guide-steps">
              <li>
                按官方文档安装 <b>OpenCode v2 CLI</b>（
                <a href="https://opencode.ai/docs/go/" target="_blank" rel="noreferrer">
                  opencode.ai/docs/go
                </a>
                ），新开终端运行 <code>opencode --version</code> 确认命令可执行。
              </li>
              <li>
                在终端运行 <code>opencode</code> 进入交互界面，输入 <code>/connect</code>{' '}
                按提示连接 OpenCode Go 账号并完成登录；登录信息由本机 OpenCode 保存，Matrix Studio
                不读取、不代填凭据。
              </li>
              <li>
                在 OpenCode 中输入 <code>/models</code> 查看并选择{' '}
                <code>opencode-go/deepseek-v4.1-flash</code>；也可在终端运行{' '}
                <code>opencode models</code> 确认列表包含该模型。
              </li>
              <li>
                检查本机 PATH：Windows 新开 PowerShell 运行{' '}
                <code>Get-Command opencode</code>（或 <code>where.exe opencode</code>），应返回可执行路径；
                若找不到，将 OpenCode / 全局 npm 的 bin 目录加入本机 PATH，重新打开终端再次确认。
              </li>
              <li>
                完全退出并重新启动 Matrix Studio（桌面版请退出 Matrix Agent 后重新打开），让后端重新检查
                PATH 并读取新环境；重启后回到「模型」页确认出现 <code>DeepSeek V4.1 Flash</code>{' '}
                （来源：OpenCode Go · 本机登录 · 云端生成），再到会话收件人选择器中明确选择。
              </li>
            </ol>
          </div>
        </div>
        <div className="pp-line">
          <span className="pp-key">能力边界</span>
          <div className="flex">
            仅支持固定模型 DeepSeek V4.1 Flash 的纯文本普通回复（可选小文本/代码附件）；不是 PI/DSH
            本地工程引擎，不支持工程任务、图片、工具或推理强度调节。Matrix Studio 不验证登录状态、额度，也不对其做在线探测。
          </div>
        </div>
      </div>
    </details>
  )
}
