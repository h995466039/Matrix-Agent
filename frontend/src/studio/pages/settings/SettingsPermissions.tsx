import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Check, CircleAlert, Loader2, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react'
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
 * The checked radio follows the last server-confirmed value. Full access
 * requires an explicit second action, including after a failed save.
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
  const [saveError, setSaveError] = useState<{ mode: StudioSessionPermissionMode; message: string } | null>(null)
  const [confirmFull, setConfirmFull] = useState(false)
  const fullOptionRef = useRef<HTMLButtonElement>(null)
  const errorRef = useRef<HTMLDivElement>(null)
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

  useEffect(() => {
    if (saveError) errorRef.current?.scrollIntoView({ block: 'nearest' })
  }, [saveError])

  const cancelFull = () => {
    setConfirmFull(false)
    fullOptionRef.current?.focus()
  }

  const choose = async (mode: StudioSessionPermissionMode, confirmed = false) => {
    if (!saved || loading || savingRef.current !== null) return
    setSaveError(null)
    if (mode === 'full_access' && saved.mode !== mode && !confirmed) {
      setConfirmFull(true)
      return
    }
    setConfirmFull(false)
    if (mode === saved.mode) return
    savingRef.current = mode
    setSaving(mode)
    try {
      const result = await updateDefaultStudioSessionPermission(
        { mode },
        newClientKey('studio-default-permission'),
      )
      if (!mountedRef.current) return
      if (!isSessionPermissionMode(result?.defaultSessionPermission?.mode)) {
        throw new Error('服务未返回已保存的权限，请重试。')
      }
      const next = normalizeSnapshot(result.defaultSessionPermission)
      setSaved(next)
    } catch (error) {
      if (!mountedRef.current) return
      setSaveError({ mode, message: errorText(error) })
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
            description={activePermissionMeta.description}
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
          仅用于此后新建的会话。其他档位选中即保存，完全访问需再次确认。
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
                    : '初始默认权限'}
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
                    ref={item.warning ? fullOptionRef : undefined}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    aria-label={`${item.label}：${item.description}`}
                    data-permission-mode={item.mode}
                    data-permission-tone={item.tone}
                    className={`studio-perm-option ${item.className}${checked ? ' is-selected' : ''}`}
                    aria-disabled={busy}
                    aria-describedby={item.warning && confirmFull ? 'full-access-scope' : undefined}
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

            {confirmFull ? (
              <div
                className="studio-perm-confirm"
                role="group"
                aria-labelledby="full-access-title"
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
                  event.preventDefault()
                  event.stopPropagation()
                  cancelFull()
                }}
              >
                <b id="full-access-title"><ShieldAlert size={16} aria-hidden="true" />将完全访问设为默认权限？</b>
                <p id="full-access-scope">
                  新会话将从「{savedMeta.label}」改为自动批准所有会话工具，包括执行命令和删除文件。已有会话继续使用各自的权限。
                </p>
                <div className="studio-perm-confirm__actions">
                  <button type="button" className="btn" data-cancel-permission autoFocus onClick={cancelFull}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn"
                    data-confirm-permission
                    onClick={(event) => {
                      if (event.detail > 1) return
                      fullOptionRef.current?.focus({ preventScroll: true })
                      void choose('full_access', true)
                    }}
                  >
                    设为新会话默认
                  </button>
                </div>
              </div>
            ) : null}

            {saving ? (
              <p className="studio-perm-default__saving" role="status">
                <Loader2 size={13} className="page-spin" aria-hidden="true" />
                正在保存为「{sessionPermissionMeta(saving).label}」…
              </p>
            ) : null}

            {saveError ? (
              <div
                ref={errorRef}
                className="page-notice page-notice--error studio-perm-default__save-error"
                role="alert"
              >
                <CircleAlert size={14} aria-hidden="true" />
                <div className="flex">
                  保存「{sessionPermissionMeta(saveError.mode).label}」失败，当前仍为「{savedMeta.label}」。
                  <details><summary>错误详情</summary>{saveError.message}</details>
                </div>
                <button
                  className="btn"
                  type="button"
                  onClick={(event) => {
                    event.currentTarget.closest('.studio-perm-default')
                      ?.querySelector<HTMLButtonElement>(`[data-permission-mode="${saveError.mode}"]`)?.focus()
                    void choose(saveError.mode)
                  }}
                >
                  重试设置为{sessionPermissionMeta(saveError.mode).label}
                </button>
              </div>
            ) : null}
          </>
        ) : null}
        </div>
      </PrefSection>
    </>
  )
}

export default SessionPermissionSettings
