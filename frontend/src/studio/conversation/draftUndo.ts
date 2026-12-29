import { forgetDraftAttachment } from '../attachments'
import type { StudioStore } from '../store'

export function clearDraftWithUndo(store: StudioStore, tabKey: string, bodyWithoutCommand?: string) {
  const current = store.getState().drafts[tabKey]
  if (!current) return
  const savedBody = bodyWithoutCommand ?? current.body
  const attachments = current.attachments ?? []
  const skillBindings = current.skillBindings ?? []
  const focusComposer = () => window.requestAnimationFrame(() => {
    if (store.getState().activeTab !== tabKey || document.querySelector('dialog[open]')) return
    const field = document.querySelector<HTMLTextAreaElement>('#message')
    if (!field || field.disabled) return
    field.focus({ preventScroll: true })
    field.setSelectionRange(field.value.length, field.value.length)
  })

  store.actions.clearDraft(tabKey)
  if (!savedBody.trim() && !attachments.length && !skillBindings.length) {
    focusComposer()
    return
  }
  store.actions.showToast(
    '已清空草稿',
    attachments.length ? '可恢复正文、附件与技能绑定。' : '可恢复正文与技能绑定。',
    'info',
    {
      label: '撤销',
      onDismiss: () => {
        // The toast can be paused or replaced. Release local files only once
        // the actual undo opportunity has ended and the draft no longer uses them.
        const retained = store.getState().drafts[tabKey]?.attachments ?? []
        for (const file of attachments) {
          if (!retained.some((item) => item.id === file.id)) forgetDraftAttachment(file.id)
        }
      },
      onClick: () => {
        const latest = store.getState().drafts[tabKey]
        if (!latest) return
        const separate = savedBody && latest.body && !savedBody.endsWith('\n')
        store.actions.updateDraft(tabKey, {
          body: savedBody + (separate ? '\n' : '') + latest.body,
          attachments: [...attachments, ...latest.attachments],
          skillBindings: [...skillBindings, ...(latest.skillBindings ?? [])],
        })
        focusComposer()
      },
    },
  )
}
