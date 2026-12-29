import { useStudio } from './store'
import { isMacShortcutPlatform, localizeShortcutKey, type ShortcutEntry } from './pages/settings/settingsUx'

export const macShortcuts = typeof navigator !== 'undefined' &&
  isMacShortcutPlatform(navigator.platform, navigator.userAgent)

const messages: ShortcutEntry[] = [
  { name: '发送消息', keys: ['Enter'], hint: '回复生成中会加入队列' },
  { name: '换行', keys: ['Shift', 'Enter'] },
  { name: '插话到当前任务', keys: ['Ctrl', 'Enter'], hint: '仅活动工程任务' },
]

const navigation: ShortcutEntry[] = [
  { name: '会话内搜索', keys: ['Ctrl', 'F'], hint: '搜索消息与工具记录' },
  { name: '上一条 / 下一条我的消息', keys: ['Alt', '↑ / ↓'], hint: '焦点在输入框外时' },
  { name: '快速切换', keys: ['Ctrl', 'K'] },
  { name: '待处理', keys: ['Ctrl', 'I'] },
]

const globalKeys: ShortcutEntry[] = [
  { name: '新建会话', keys: ['Ctrl', 'N'] },
  { name: '设置', keys: ['Ctrl', ','] },
  { name: '切换左侧栏', keys: ['Ctrl', 'B'] },
  { name: '切换工作台', keys: ['Ctrl', 'Alt', 'B'] },
  { name: '切换工作台终端', keys: ['Ctrl', '`'] },
  { name: '快捷键帮助', keys: ['?'], hint: '会话输入框外' },
  { name: '关闭搜索、菜单或弹层', keys: ['Esc'] },
]

export function useShortcutGroups(includeCommands: boolean) {
  const targets = useStudio((state) => state.targets)
  const groups = [
    { title: '消息', items: messages },
    { title: '搜索与跳转', items: navigation },
    { title: '全局', items: globalKeys },
  ]
  if (includeCommands) {
    const kinds = new Set(targets.map((target) => target.kind))
    const objects = [
      '/model',
      ...(kinds.has('agent') ? ['/agent'] : []),
      ...(kinds.has('bot') ? ['/bot'] : []),
      ...(kinds.has('team') ? ['/team'] : []),
    ]
    groups.push({
      title: '输入框命令',
      items: [
        { name: '使用命令', keys: ['/'] },
        ...(targets.length ? [{ name: '选择对象', keys: objects }] : []),
        { name: '关联项目', keys: ['/project'] },
        { name: '引用上下文', keys: ['@'] },
      ],
    })
  }
  return groups
}

export function ShortcutKeys({ keys }: { keys: string[] }) {
  return keys.map((key) => <kbd key={key}>{localizeShortcutKey(key, macShortcuts)}</kbd>)
}
