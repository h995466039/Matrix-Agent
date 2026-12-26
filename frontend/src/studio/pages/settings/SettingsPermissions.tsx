import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Check, CircleAlert, Loader2, RefreshCw, ShieldCheck } from 'lucide-react'
import {
  getDefaultStudioSessionPermission,
  newClientKey,
  updateDefaultStudioSessionPermission,
} from '../../../api'
import type { StudioSessionPermissionMode } from '../../../types'
import {
  SESSION_PERMISSION_MODES,
  isSessionPermissionMode,
  normalizeSessionPermissionState,
  sessionPermissionMeta,
} from '../../conversation/permissionModel'
import { useActiveProjection, useStudioActions } from '../../store'
import { ErrorLine, LoadingLine, Pill, PrefRow, PrefSection, formatDateTime } from '../ui'
import { errorText } from '../../types'

interface DefaultPermissionSnapshot {
  mode: StudioSessionPermissionMode
  updatedAt: string | null
}

function normalizeSnapshot(value: unknown): DefaultPermissionSnapshot {
  const raw =
    value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const mode = isSessionPermissionMode(raw.mode) ? raw.mode : 'ask'
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null
  return { mode, updatedAt }
}

function handlePermissionGroupKeys(event: KeyboardEvent<HTMLDivElement>) {
  if (
    event.key !== 'ArrowDown' &&
    event.key !== 'ArrowRight' &&
    event.key !== 'ArrowUp' &&
    event.key !== 'ArrowLeft' &&
    event.key !== 'Home' &&
    event.key !== 'End'
  ) {
    return
  }
  const options = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'),
  )
  if (!options.length) return
  const currentIndex = options.indexOf(document.activeElement as HTMLButtonElement)
  if (currentIndex < 0) return
  event.preventDefault()
  let nextIndex = currentIndex
  if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
    nextIndex = (currentIndex + 1) % options.length
  } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
    nextIndex = (currentIndex - 1 + options.length) % options.length
  } else if (event.key === 'Home') {
    nextIndex = 0
  } else {
    nextIndex = options.length - 1
  }
  options[nextIndex]?.focus()
}

/**
 * Global default permission copied into newly created Studio conversations.
 * Existing conversations keep their own per-conversation mode. Selecting a
 * mode saves immediately; the checked radio only moves after the server
 * confirms, so a failed write never looks successful.
 */
export function SessionPermissionSettings() {
  const actions = useStudioActions()
  const activeProjection = useActiveProjection()
  const activePermissionMode = activeProjection?.studio?.sessionPermission
    ? normalizeSessionPermissionState(activeProjection.studio.sessionPermission)
    : null
  const activePermissionMeta = activePermissionMode
    ? sessionPermissionMeta(activePermissionMode.mode)
    : null
  const [saved, setSaved] = useState<DefaultPermissionSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState<StudioSessionPermissionMode | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const savingRef = useRef<StudioSessionPermissionMode | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setSaveError(null)
    void (async () => {
      try {
        const result = await getDefaultStudioSessionPermission()
        if (cancelled) return
        setSaved(normalizeSnapshot(result?.defaultSessionPermission))
        setLoading(false)
      } catch (error) {
        if (cancelled) return
        setLoadError(errorText(error))
        setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [reloadToken])

  const choose = async (mode: StudioSessionPermissionMode) => {
    if (!saved || loading || savingRef.current !== null) return
    if (mode === saved.mode) return
    savingRef.current = mode
    setSaving(mode)
    setSaveError(null)
    try {
      const result = await updateDefaultStudioSessionPermission(
        { mode },
        newClientKey('studio-default-permission'),
      )
      if (!mountedRef.current) return
      const next = normalizeSnapshot(result?.defaultSessionPermission ?? { mode })
      setSaved(next)
      const meta = sessionPermissionMeta(next.mode)
      actions.showToast(
        `新会话默认权限已更新为 ${meta.label}`,
        meta.warning
          ? '之后新建的会话将自动执行所有工具，不再逐次确认；已有会话不受影响。'
          : '之后新建的会话将按此权限初始化；已有会话继续使用各自权限。',
        meta.warning ? 'warn' : 'ok',
      )
    } catch (error) {
      if (!mountedRef.current) return
      const message = errorText(error)
      setSaveError(message)
      actions.showToast('默认会话权限更新失败', message, 'error')
    } finally {
      savingRef.current = null
      if (mountedRef.current) setSaving(null)
    }
  }

  const savedMeta = saved ? sessionPermissionMeta(saved.mode) : null
  const busy = loading || saving !== null

  return (
    <>
      {activeProjection && activePermissionMeta ? (
        <PrefSection title="当前会话">
          <PrefRow
            label={activeProjection.conversation.title || activeProjection.conversation.id}
            description={`当前会话权限：${activePermissionMeta.label}（${activePermissionMeta.description}）。下方默认设置不会改写已有会话；如需调整当前会话，请返回会话输入区下方的权限选择器。`}
          >
            <span className="row">
              <Pill tone={activePermissionMeta.warning ? 'warn' : 'muted'}>
                {activePermissionMeta.label}
              </Pill>
              <button type="button" className="btn" onClick={() => actions.closePage()}>
                返回会话修改
              </button>
            </span>
          </PrefRow>
        </PrefSection>
      ) : null}
      <PrefSection title="新会话默认权限">
        <div className="studio-perm-default">
        <p className="studio-perm-default__hint">
          仅影响新建会话；已有会话继续使用各自权限；默认新会话受此设置初始化。
        </p>

        {loading ? (
          <LoadingLine label="正在读取默认会话权限…" />
        ) : loadError ? (
          <div className="studio-perm-default__error">
            <ErrorLine message={`读取默认会话权限失败：${loadError}`} />
            <button
              type="button"
              className="btn"
              onClick={() => setReloadToken((token) => token + 1)}
            >
              <RefreshCw size={13} aria-hidden="true" />
              重试
            </button>
          </div>
        ) : saved && savedMeta ? (
          <>
            <div className="studio-perm-default__current" aria-live="polite">
              <span className="studio-perm-default__current-icon" data-tone={savedMeta.tone}>
                <ShieldCheck size={16} aria-hidden="true" />
              </span>
              <span className="stack flex">
                <b>
                  当前生效：{savedMeta.label}
                  {savedMeta.warning ? <span className="studio-perm-warn-tag">高风险</span> : null}
                </b>
                <small>
                  {saved.updatedAt
                    ? `最后更新于 ${formatDateTime(saved.updatedAt)}`
                    : '尚未保存过默认值，当前使用初始默认「询问批准」'}
                </small>
              </span>
            </div>

            <div
              className="studio-perm-options"
              role="radiogroup"
              aria-label="新会话默认权限"
              aria-busy={saving !== null}
              onKeyDown={handlePermissionGroupKeys}
            >
              {SESSION_PERMISSION_MODES.map((item) => {
                const checked = saved.mode === item.mode
                const pending = saving === item.mode
                return (
                  <button
                    key={item.mode}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    aria-label={`${item.label}：${item.description}`}
                    data-permission-mode={item.mode}
                    data-permission-tone={item.tone}
                    className={`studio-perm-option ${item.className}${checked ? ' is-selected' : ''}`}
                    disabled={busy}
                    onClick={() => void choose(item.mode)}
                  >
                    <span className="studio-perm-option__radio" aria-hidden="true">
                      {pending ? (
                        <Loader2 size={13} className="page-spin" />
                      ) : checked ? (
                        <Check size={13} />
                      ) : null}
                    </span>
                    <span className="studio-perm-option__text">
                      <b>
                        {item.label}
                        {item.warning ? <span className="studio-perm-warn-tag">高风险</span> : null}
                      </b>
                      <small>{item.description}</small>
                    </span>
                  </button>
                )
              })}
            </div>

            {saving ? (
              <p className="studio-perm-default__saving" role="status">
                <Loader2 size={13} className="page-spin" aria-hidden="true" />
                正在保存为「{sessionPermissionMeta(saving).label}」…
              </p>
            ) : null}

            {saveError ? (
              <p
                className="page-notice page-notice--error studio-perm-default__save-error"
                role="alert"
              >
                <CircleAlert size={14} aria-hidden="true" />
                <span>
                  保存失败：{saveError}。已保留原设置「{savedMeta.label}」。
                </span>
              </p>
            ) : null}

            <p className="studio-perm-default__note">
              点击模式即保存；默认仅作用于随后创建的会话，不会改写已有会话的权限。
            </p>
          </>
        ) : null}
        </div>
      </PrefSection>
    </>
  )
}

export default SessionPermissionSettings
