import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { Bot, Loader2, Trash2, Users, X } from 'lucide-react'
import {
  createStudioGroup,
  deleteStudioGroup,
  getStudioGroup,
  listStudioProfiles,
  newClientKey,
  updateStudioGroup,
  type StudioProfileItem,
} from '../../api'
import type { StudioGroupRoomItem } from '../../types'
import { useStudioActions } from '../store'
import { errorText } from '../types'

interface GroupChatDialogProps {
  /** Conversation id of an existing group room; omit to create a new room. */
  roomId?: string | null
  onClose: () => void
}

export default function GroupChatDialog({ roomId = null, onClose }: GroupChatDialogProps) {
  const actions = useStudioActions()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const nameRef = useRef<HTMLInputElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const editing = Boolean(roomId)
  const [room, setRoom] = useState<StudioGroupRoomItem | null>(null)
  const [profiles, setProfiles] = useState<StudioProfileItem[]>([])
  const [loading, setLoading] = useState(true)
  const [name, setName] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const confirmDeleteRef = useRef(false)
  confirmDeleteRef.current = confirmDelete

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const onCancel = (event: Event) => {
      event.preventDefault()
      if (confirmDeleteRef.current) {
        setConfirmDelete(false)
        setError('')
        return
      }
      onCloseRef.current()
    }
    dialog.addEventListener('cancel', onCancel)
    if (!dialog.open) {
      try {
        dialog.showModal()
      } catch {
        dialog.setAttribute('open', '')
      }
    }
    const frame = window.requestAnimationFrame(() => {
      nameRef.current?.focus({ preventScroll: true })
    })
    return () => {
      window.cancelAnimationFrame(frame)
      dialog.removeEventListener('cancel', onCancel)
      if (dialog.open) dialog.close()
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    Promise.all([
      listStudioProfiles({ kind: 'bot' }).then((result) => result.items ?? []),
      roomId ? getStudioGroup(roomId).then((result) => result.item) : Promise.resolve(null),
    ])
      .then(([botProfiles, existing]) => {
        if (cancelled) return
        setProfiles(botProfiles)
        if (existing) {
          setRoom(existing)
          setName(existing.name)
          setSelectedIds(existing.members.map((member) => member.profileId))
        }
      })
      .catch((caught) => {
        if (!cancelled) setError(errorText(caught))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [roomId])

  const selectedProfiles = useMemo(
    () =>
      selectedIds
        .map((id) => profiles.find((profile) => profile.id === id))
        .filter((profile): profile is StudioProfileItem => Boolean(profile)),
    [profiles, selectedIds],
  )

  const duplicateNames = useMemo(() => {
    const seen = new Set<string>()
    const duplicates = new Set<string>()
    for (const profile of selectedProfiles) {
      const key = profile.name.trim().toLowerCase()
      if (seen.has(key)) duplicates.add(profile.name.trim())
      seen.add(key)
    }
    return [...duplicates]
  }, [selectedProfiles])

  const enabledProfiles = useMemo(
    () => profiles.filter((profile) => profile.enabled),
    [profiles],
  )
  const defaultResponder = useMemo(
    () => selectedProfiles.find((profile) => profile.enabled) ?? null,
    [selectedProfiles],
  )

  const toggleMember = (profile: StudioProfileItem) => {
    if (!profile.enabled && !selectedIds.includes(profile.id)) return
    setSelectedIds((current) =>
      current.includes(profile.id)
        ? current.filter((id) => id !== profile.id)
        : [...current, profile.id],
    )
    setError('')
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    if (selectedIds.length === 0) {
      setError('至少选择一个 Bot 成员。')
      return
    }
    if (duplicateNames.length > 0) {
      setError(`成员名称必须唯一：${duplicateNames.join('、')} 重复了。请先在设置中修改 Bot 名称。`)
      return
    }
    const nextName = name.trim()
    if (nextName.length > 120) {
      setError('群聊名称最多 120 个字符。')
      return
    }
    setBusy('save')
    setError('')
    try {
      if (room) {
        const result = await updateStudioGroup(
          room.conversationId,
          {
            expectedVersion: room.version,
            ...(nextName ? { name: nextName } : {}),
            memberIds: selectedIds,
          },
          newClientKey('studio-group'),
        )
        await actions.refreshConversations()
        await actions.refreshProjection(result.item.conversationId)
        actions.showToast('群聊已更新', result.item.name, 'ok')
        onClose()
        return
      }
      const result = await createStudioGroup(
        {
          ...(nextName ? { name: nextName } : {}),
          memberIds: selectedIds,
        },
        newClientKey('studio-group'),
      )
      await actions.refreshConversations()
      await actions.openConversation(result.item.conversationId)
      actions.showToast(
        'Bot 群聊已创建',
        `${result.item.name} · 输入 @成员名 交棒，不 @ 时由首位成员回答`,
        'ok',
      )
      onClose()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy('')
    }
  }

  const removeRoom = async () => {
    if (!room || busy) return
    setBusy('delete')
    setError('')
    try {
      await deleteStudioGroup(room.conversationId, room.version, newClientKey('studio-group'))
      await actions.refreshConversations()
      actions.closeTab(room.conversationId)
      actions.showToast('群聊已删除', room.name, 'ok')
      onClose()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy('')
    }
  }

  const onDialogClick = (event: MouseEvent<HTMLDialogElement>) => {
    if (event.target === event.currentTarget) onClose()
  }

  return (
    <dialog
      id="panel"
      ref={dialogRef}
      className="project-create studio-group-dialog"
      aria-labelledby="panel-title"
      onClick={onDialogClick}
    >
      <header className="modal-head">
        <h2 id="panel-title">
          <Users size={18} aria-hidden="true" />
          {editing ? '编辑 Bot 群聊' : '新建 Bot 群聊'}
        </h2>
        <button
          type="button"
          className="icon"
          title="关闭 · Esc"
          aria-label="关闭群聊设置"
          onClick={onClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <form className="studio-project-create studio-group-form" onSubmit={(event) => void submit(event)} autoComplete="off">
        <div className="modal-body">
          <p className="studio-project-create__hint">
            把多个 Bot 放进同一个群聊。发送消息时用 <code>@Bot</code> 指定成员；
            未 @ 时由首个可用成员回答；Bot 在回复中 @ 其他成员会自动交棒（最多 6 跳）。
          </p>
          <label className="cat-field">
            <span>群聊名称（可选）</span>
            <input
              ref={nameRef}
              name="groupName"
              value={name}
              maxLength={120}
              placeholder={
                editing ? '留空则保留当前群聊名称' : '留空则使用成员名称自动命名'
              }
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <div className="studio-group-members-head">
            <b>Bot 成员</b>
            <small>
              已选 {selectedIds.length} 个
              {defaultResponder ? ` · 未 @ 默认由 ${defaultResponder.name} 回应` : ''}
            </small>
          </div>
          {loading ? (
            <p className="pp-empty">正在读取 Bot 列表…</p>
          ) : profiles.length === 0 ? (
            <p className="pp-empty">还没有 Bot。请先在 设置 → Bots 中创建并启用 Bot。</p>
          ) : (
            <>
              {enabledProfiles.length === 0 ? (
                <p className="cat-notice warn" role="status">
                  当前没有已启用的 Bot 成员，请先在设置 → Bots 中启用 Bot 后再创建群聊。
                </p>
              ) : null}
              <div className="studio-group-members" role="group" aria-label="Bot 群聊成员">
                {profiles.map((profile) => {
                  const checked = selectedIds.includes(profile.id)
                  const order = selectedIds.indexOf(profile.id)
                  const isDefault = checked && profile.id === defaultResponder?.id
                  return (
                    <label
                      key={profile.id}
                      className="studio-group-member"
                      data-disabled={!profile.enabled ? 'true' : undefined}
                      data-checked={checked ? 'true' : undefined}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={(!profile.enabled && !checked) || busy === 'save'}
                        onChange={() => toggleMember(profile)}
                      />
                      <span className="avatar">
                        <Bot size={14} aria-hidden="true" />
                      </span>
                      <span className="stack flex">
                        <b>{profile.name}</b>
                        <small>
                          {profile.enabled ? profile.bio || 'Bot' : '已停用，不能加入群聊'}
                        </small>
                      </span>
                      {!profile.enabled ? (
                        <em>已停用</em>
                      ) : checked ? (
                        <em className={isDefault ? 'studio-group-order is-default' : 'studio-group-order'}>
                          {isDefault ? '默认回应' : `第 ${order + 1} 位`}
                        </em>
                      ) : null}
                    </label>
                  )
                })}
              </div>
            </>
          )}
          {!loading && profiles.length > 0 && selectedIds.length === 0 ? (
            <p className="studio-group-hint" role="status">
              至少选择 1 个 Bot 成员后即可创建群聊。
            </p>
          ) : null}
          {duplicateNames.length > 0 ? (
            <p className="cat-notice warn" role="status">
              成员必须拥有不同名称：{duplicateNames.join('、')} 重复。请先在 Bot 设置中修改名称。
            </p>
          ) : null}
          {error ? (
            <p className="cat-notice warn" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <footer className="modal-actions">
          {room && !confirmDelete ? (
            <button
              type="button"
              className="btn page-danger studio-group-delete"
              onClick={() => setConfirmDelete(true)}
              disabled={!!busy}
            >
              <Trash2 size={14} aria-hidden="true" />
              删除群聊
            </button>
          ) : null}
          {confirmDelete ? (
            <Fragment key="group-delete-confirm">
              <span className="warn studio-group-delete-confirm">
                确认删除该群聊及聊天记录？
              </span>
              <span className="flex" />
              <button
                key="cancel-delete"
                type="button"
                className="btn"
                onClick={() => {
                  setConfirmDelete(false)
                  setError('')
                }}
                disabled={!!busy}
              >
                取消
              </button>
              <button
                key="confirm-delete"
                type="button"
                className="btn page-danger"
                onClick={() => void removeRoom()}
                disabled={!!busy}
              >
                {busy === 'delete' ? (
                  <Loader2 size={14} className="studio-spin" aria-hidden="true" />
                ) : (
                  <Trash2 size={14} aria-hidden="true" />
                )}
                {busy === 'delete' ? '删除中…' : '确认删除'}
              </button>
            </Fragment>
          ) : (
            <Fragment key="group-edit-actions">
              <span className="flex" />
              <button
                key="cancel-edit"
                type="button"
                className="btn"
                onClick={onClose}
                disabled={!!busy}
              >
                取消
              </button>
              <button
                key="save-group"
                type="submit"
                className="btn primary"
                disabled={
                  !!busy ||
                  loading ||
                  selectedIds.length === 0 ||
                  duplicateNames.length > 0
                }
              >
                {busy === 'save' ? (
                  <Loader2 size={14} className="studio-spin" aria-hidden="true" />
                ) : (
                  <Users size={14} aria-hidden="true" />
                )}
                {busy === 'save' ? '保存中…' : editing ? '保存更改' : '创建群聊'}
              </button>
            </Fragment>
          )}
        </footer>
      </form>
    </dialog>
  )
}
