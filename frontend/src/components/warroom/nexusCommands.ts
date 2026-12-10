import type { RelationType } from '../../types'

export type NexusPreset = 'all' | 'build' | 'recon' | 'test'

export type NexusCommand =
  | { kind: 'preset'; preset: NexusPreset }
  | { kind: 'memory' }
  | { kind: 'timeline' }
  | { kind: 'merge' }
  | { kind: 'fit' }
  | { kind: 'reset' }
  | { kind: 'focus'; code: string }
  | { kind: 'impact'; code: string }
  | { kind: 'whatif'; code: string }
  | { kind: 'offline-clear' }
  | { kind: 'link'; from: string; to: string; relation: RelationType }
  | { kind: 'help' }
  | { kind: 'unknown'; raw: string }

const RELATIONS: RelationType[] = ['hierarchy', 'authority', 'dependency', 'interface']

const normalizeCode = (value: string) => value.replace(/^repo:/i, '').toUpperCase()

export function parseNexusCommand(input: string): NexusCommand {
  const raw = input.trim().replace(/^\/+/, '').trim()
  if (!raw) return { kind: 'unknown', raw: '' }
  const tokens = raw.split(/\s+/)
  const head = tokens[0].toLowerCase()
  const rest = tokens.slice(1)

  if (['help', '?', 'h', '命令', '帮助'].includes(head)) return { kind: 'help' }
  if (['all', '全景', '全部'].includes(head)) return { kind: 'preset', preset: 'all' }
  if (['build', 'dev', '开发'].includes(head)) return { kind: 'preset', preset: 'build' }
  if (['recon', 'investigate', '调查', '侦察'].includes(head)) {
    return { kind: 'preset', preset: 'recon' }
  }
  if (['test', 'tests', '测试'].includes(head)) return { kind: 'preset', preset: 'test' }
  if (['memory', 'blackboard', '记忆', '黑板'].includes(head)) return { kind: 'memory' }
  if (['timeline', 'time', '时间', '时间线'].includes(head)) return { kind: 'timeline' }
  if (['merge', 'train', 'merge-train', '合并', '列车'].includes(head)) return { kind: 'merge' }
  if (['fit', '适应'].includes(head)) return { kind: 'fit' }
  if (['reset', '布局', '重置'].includes(head)) return { kind: 'reset' }
  if (['clear', 'offline-clear', '恢复', '清除演习'].includes(head)) {
    return { kind: 'offline-clear' }
  }

  if (['focus', 'locate', '定位', '聚焦'].includes(head)) {
    const code = rest[0]
    if (code) return { kind: 'focus', code: normalizeCode(code) }
  }
  if (['impact', 'blast', '影响', '影响面'].includes(head)) {
    const code = rest[0]
    if (code) return { kind: 'impact', code: normalizeCode(code) }
  }
  if (['whatif', 'what-if', 'offline', '掉线', '演习'].includes(head)) {
    const code = rest[0]
    if (code) return { kind: 'whatif', code: normalizeCode(code) }
  }
  if (['link', 'connect', '连接', '关联'].includes(head) && rest.length >= 2) {
    const from = normalizeCode(rest[0]!)
    const to = normalizeCode(rest[1]!)
    const requested = rest[2]?.toLowerCase()
    const relation =
      requested && RELATIONS.includes(requested as RelationType)
        ? (requested as RelationType)
        : 'dependency'
    return { kind: 'link', from, to, relation }
  }

  return { kind: 'unknown', raw }
}

export interface CommandSuggestion {
  command: string
  zh: string
  en: string
}

export const NEXUS_COMMAND_SUGGESTIONS: CommandSuggestion[] = [
  { command: '/tests', zh: '测试视图', en: 'Test view' },
  { command: '/memory', zh: '任务记忆', en: 'Mission memory' },
  { command: '/merge', zh: '合并列车', en: 'Merge train' },
  { command: '/timeline', zh: '时间刮擦', en: 'Time scrub' },
  { command: '/focus API', zh: '定位仓库', en: 'Focus a repo' },
  { command: '/impact API', zh: '影响面雷达', en: 'Blast radius' },
  { command: '/whatif API', zh: '掉线演习', en: 'Offline drill' },
  { command: '/link API WEB', zh: '建立依赖', en: 'Create a dependency' },
  { command: '/help', zh: '全部指令', en: 'All commands' },
]
