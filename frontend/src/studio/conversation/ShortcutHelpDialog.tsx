import { ModalDialog } from '../components/ui'
import { ShortcutKeys, useShortcutGroups } from '../shortcuts'
import { useStudioActions } from '../store'

export default function ShortcutHelpDialog({ onClose }: { onClose: () => void }) {
  const actions = useStudioActions()
  const groups = useShortcutGroups(false)
  return (
    <ModalDialog
      title="会话快捷键"
      size="narrow"
      onClose={onClose}
      className="conv-shortcut-dialog"
      footer={
        <>
          <button type="button" className="btn" onClick={() => {
            onClose()
            actions.openSettings('keys')
          }}>
            查看全部快捷键
          </button>
          <button type="button" className="btn primary" onClick={onClose}>
            知道了
          </button>
        </>
      }
    >
      {groups.map(({ title, items }) => (
        <section key={title}>
          <h3>{title}</h3>
          <div className="conv-shortcuts" role="list" aria-label={title}>
            {items.map((item) => (
              <div className="conv-shortcut-row" role="listitem" key={item.name}>
                <span className="conv-shortcut-copy">
                  <strong>{item.name}</strong>
                  {item.hint ? <small>{item.hint}</small> : null}
                </span>
                <span className="conv-shortcut-keys"><ShortcutKeys keys={item.keys} /></span>
              </div>
            ))}
          </div>
        </section>
      ))}
    </ModalDialog>
  )
}
