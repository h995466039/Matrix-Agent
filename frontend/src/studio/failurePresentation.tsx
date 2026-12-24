import './failurePresentation.css'

export interface FailurePresentation {
  summary: string
  suggestion?: string
  raw: string
}

interface FailureRule {
  pattern: RegExp
  replace: string
  suggestion: string
}

const FAILURE_RULES: FailureRule[] = [
  {
    pattern: /PI RPC exited without agent_settled\.?/i,
    replace: 'PI 引擎执行中断：进程在完成前异常退出（未收到完成事件）。',
    suggestion: '请确认本机 PI 引擎可正常运行，再重试该步骤；这通常表示执行进程异常退出，并不等同于仓库已被修改。',
  },
  {
    pattern: /PI handled the prompt without starting a run\.?/i,
    replace: 'PI 引擎未启动执行回合。',
    suggestion: '请检查本机 PI 引擎配置与会话状态后重试。',
  },
  {
    pattern: /PI rejected the prompt\.?/i,
    replace: 'PI 引擎拒绝了本次任务。',
    suggestion: '请检查任务内容与本机 PI 引擎状态后重试。',
  },
  {
    pattern: /PI run settled as aborted\.?/i,
    replace: 'PI 引擎执行被中止，未能正常完成。',
    suggestion: '请确认没有外部中止或引擎异常，再重试该步骤。',
  },
  {
    pattern: /PI produced no output for [^.\n]+ and was terminated\.?/i,
    replace: 'PI 引擎长时间无输出，进程已被终止。',
    suggestion: '请检查本机 PI 引擎与网络/模型响应状态后重试。',
  },
  {
    pattern: /Unable to start PI RPC:\s*[^\n]+/i,
    replace: '无法启动 PI 引擎进程。',
    suggestion: '请确认本机已安装可用的 PI CLI，并检查引擎运行环境后重试。',
  },
  {
    pattern: /PI RPC[^.\n]*?timed out\.?/i,
    replace: 'PI 引擎通信超时。',
    suggestion: '请检查本机 PI 引擎是否响应缓慢或已退出，再重试该步骤。',
  },
  {
    pattern: /Unable to start DSH[^\n]*/i,
    replace: '无法启动 DSH 引擎进程。',
    suggestion: '请确认本机 DSH CLI 可用并检查引擎运行环境后重试。',
  },
  {
    pattern: /agent_settled/i,
    replace: 'PI 引擎未正常完成（未收到完成事件）。',
    suggestion: '请检查本机 PI 引擎状态后重试；原始错误详情保留在下方。',
  },
]

const OPENCODE_TEMP_FAILURE_PATTERN =
  /OPENCODE_TEMP_UNAVAILABLE|无法创建\s*OpenCode\s*临时(?:工作)?目录/i

function looksLikeTechnicalFailure(text: string): boolean {
  if (/[\u3400-\u9fff]/.test(text)) return false
  return /(?:PI|DSH|RPC|agent_settled|ENOENT|EACCES|EPERM|ETIMEDOUT|spawn|stderr|exit(?:ed)?(?:\s+with)?\s+code|protocol|timed?\s*out|abort(?:ed)?)/i.test(
    text,
  )
}

/**
 * Presentation-only mapping for known raw engine/protocol failure text.
 * The original error text is always preserved in `raw` for diagnostics.
 */
export function presentFailure(text: string): FailurePresentation | null {
  const raw = text.trim()
  if (!raw) return null
  const openCodeTemp = OPENCODE_TEMP_FAILURE_PATTERN.test(raw)
  if (openCodeTemp) {
    return {
      summary: '无法创建 OpenCode 临时工作目录。',
      suggestion: '请检查应用数据目录/临时目录的写入权限或磁盘空间后重试。',
      raw,
    }
  }
  for (const rule of FAILURE_RULES) {
    if (!rule.pattern.test(raw)) continue
    const summary = raw.replace(rule.pattern, rule.replace)
    if (summary !== raw) {
      return { summary, suggestion: rule.suggestion, raw }
    }
  }
  if (looksLikeTechnicalFailure(raw)) {
    return {
      summary: '本地编码引擎执行未正常完成。',
      suggestion: '请检查本机引擎状态与工作区后重试；原始错误详情保留在下方。',
      raw,
    }
  }
  return null
}

export function FailureNote({
  text,
  className,
}: {
  text: string
  className?: string
}) {
  const failure = presentFailure(text)
  if (!failure) {
    return (
      <div className={`studio-failure-note${className ? ` ${className}` : ''}`} data-failure="plain">
        {text}
      </div>
    )
  }
  return (
    <div className={`studio-failure-note${className ? ` ${className}` : ''}`} data-failure="raw">
      <span className="studio-failure-summary">{failure.summary}</span>
      {failure.suggestion ? (
        <small className="studio-failure-suggestion">{failure.suggestion}</small>
      ) : null}
      <details className="studio-failure-raw">
        <summary>原始错误详情</summary>
        <pre>{failure.raw}</pre>
      </details>
    </div>
  )
}
