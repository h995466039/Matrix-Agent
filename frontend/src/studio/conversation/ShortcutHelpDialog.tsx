import { ModalDialog } from '../components/ui'

const SHORTCUTS: Array<{ keys: string[]; label: string; hint?: string }> = [
  { keys: ['Enter'], label: '发送消息', hint: '普通回复生成中会加入排队跟进' },
  { keys: ['Shift', 'Enter'], label: '输入换行' },
  {
    keys: ['Ctrl/⌘', 'Enter'],
    label: '插话到当前工程任务',
    hint: '仅活动工程任务路线可用，也可从发送按钮菜单选择',
  },
  { keys: ['Ctrl/⌘', 'F'], label: '会话内搜索', hint: '搜索消息正文与工具记录，上/下一条跳转' },
  { keys: ['Alt', '↑ / ↓'], label: '上一条 / 下一条我的消息' },
  { keys: ['?'], label: '打开本快捷键清单', hint: '输入框聚焦时不会触发' },
  { keys: ['Esc'], label: '关闭搜索、建议菜单或弹层' },
  { keys: ['Ctrl/⌘', 'K'], label: '快速切换会话与页面' },
  { keys: ['Ctrl/⌘', 'N'], label: '新建会话' },
  { keys: ['Ctrl/⌘', 'B'], label: '展开 / 收起侧栏' },
  { keys: ['Ctrl/⌘', '`'], label: '打开工作台终端' },
]

export default function ShortcutHelpDialog({ onClose }: { onClose: () => void }) {
  return (
    <ModalDialog
      title="会话快捷键"
      subtitle="键盘操作覆盖发送、插话、搜索与长会话跳转。"
      size="narrow"
      onClose={onClose}
      className="conv-shortcut-dialog"
      footer={
        <button type="button" className="btn primary" onClick={onClose}>
          知道了
        </button>
      }
    >
      <div className="conv-shortcuts" role="list">
        {SHORTCUTS.map((shortcut) => (
          <div className="conv-shortcut-row" role="listitem" key={`${shortcut.keys.join('+')}-${shortcut.label}`}>
            <span className="conv-shortcut-keys">
              {shortcut.keys.map((key, index) => (
                <span key={`${key}-${index}`} className="conv-shortcut-key-group">
                  {index > 0 ? <span className="conv-shortcut-plus">+</span> : null}
                  <kbd>{key}</kbd>
                </span>
              ))}
            </span>
            <span className="conv-shortcut-copy">
              <strong>{shortcut.label}</strong>
              {shortcut.hint ? <small>{shortcut.hint}</small> : null}
            </span>
          </div>
        ))}
      </div>
    </ModalDialog>
  )
}
