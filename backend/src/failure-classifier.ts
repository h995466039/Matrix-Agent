/**
 * Turn common provider/runtime failures into an actionable operator message
 * instead of a generic "exited non-zero" result.
 */
export function classifyFailure(log: string): string | undefined {
  const lower = log.toLowerCase()
  if (
    lower.includes('insufficient_quota') ||
    lower.includes('quota') ||
    lower.includes('额度已用尽') ||
    lower.includes('429')
  ) {
    return '引擎额度不足（429 / insufficient_quota）。请充值对应供应商，或在任务里切换引擎/模型。'
  }
  if (
    lower.includes('no api key') ||
    lower.includes('unauthorized') ||
    lower.includes('401') ||
    lower.includes('not logged in') ||
    lower.includes('no project session found')
  ) {
    return '引擎缺少可用凭证或未登录。请先在引擎中配置 API Key / 登录后再派发。'
  }
  if (
    lower.includes('unknown model') ||
    lower.includes('model not found') ||
    lower.includes('invalid model') ||
    lower.includes('models.json error')
  ) {
    return '引擎模型配置无效。请检查 Settings → 执行引擎中的默认模型，或修复引擎自身的模型配置。'
  }
  if (
    lower.includes('context length') ||
    lower.includes('context window') ||
    lower.includes('maximum context') ||
    lower.includes('too many tokens') ||
    lower.includes('reduce the length') ||
    lower.includes('prompt is too long')
  ) {
    return '上下文超出模型限制。请缩小任务范围、减少附带文件，或切换到更大上下文的模型。'
  }
  if (
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('too many requests') ||
    lower.includes('overloaded') ||
    lower.includes('service unavailable') ||
    lower.includes('503')
  ) {
    return '引擎服务暂时不可用（限流或过载）。请稍后重试，或切换引擎/模型。'
  }
  if (
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('etimedout') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('connection refused') ||
    lower.includes('connection reset') ||
    lower.includes('network error') ||
    lower.includes('fetch failed') ||
    lower.includes('enotfound')
  ) {
    return '引擎网络连接失败或超时。请检查代理、网络与引擎服务端状态后重试。'
  }
  if (
    lower.includes('permission denied') ||
    lower.includes('eacces') ||
    lower.includes('eperm') ||
    lower.includes('operation not permitted')
  ) {
    return '引擎没有文件或命令权限。请检查工作区权限、杀毒软件拦截或沙箱设置。'
  }
  if (lower.includes('no space left') || lower.includes('enospc') || lower.includes('disk full')) {
    return '磁盘空间不足。请清理磁盘后重试。'
  }
  if (
    lower.includes('program not found') ||
    lower.includes('is not recognized') ||
    lower.includes('no such file') ||
    lower.includes('command not found') ||
    lower.includes('cannot find') ||
    lower.includes('cannot find the file specified') ||
    lower.includes('enoent')
  ) {
    return '引擎命令不可用。请检查本机是否安装该 CLI，以及 Settings 中的命令通道。'
  }
  return undefined
}
