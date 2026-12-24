export interface ProfileRequestPolicyProfile {
  kind: string
  enabled: boolean
  projectIds?: string[] | null
  permission?: string | null
}

export interface ProfileRequestPolicyRequest {
  state?: string | null
  projectId?: string | null
}

export function profileRequestBlockReason(
  profile: ProfileRequestPolicyProfile,
  request: ProfileRequestPolicyRequest,
): string | null {
  if (request.state && request.state !== 'pending') {
    return '该请求已处理，不能重复答复。'
  }
  if (!profile.enabled) {
    return '角色已停用，请先启用角色后再答复请求。'
  }
  if (request.projectId && profile.kind === 'bot') {
    const allowed = profile.projectIds ?? []
    if (allowed.length > 0 && !allowed.includes(request.projectId)) {
      return '请求关联的项目不在该 Bot 允许访问的项目范围内，无法答复。'
    }
  }
  return null
}

export function profileRequestSemanticsNote(profile: ProfileRequestPolicyProfile): string {
  if (profile.kind === 'agent' && profile.permission === 'read') {
    return '答复会创建或复用该 Agent 的真实 Studio 会话并写入一轮普通回复；只读权限不会因此获得工程写权限。'
  }
  if (profile.kind === 'bot') {
    return '答复会创建或复用与该 Bot 关联的真实 Studio 会话，并把所选决定写入一轮回复；不会扩大 Bot 的项目或工具权限。'
  }
  return '答复会创建或复用与该 Agent 关联的真实 Studio 会话并写入一轮回复；不会自动授权工程任务或扩大权限。'
}
