import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ModalDialog } from '../components/ui'
import { useStudio, useStudioActions } from '../store'
import SshSettings from '../tools/SshSettings'
import { PageDialog } from './ui'
import { AccessSettings } from './settings/SettingsAccess'
import { ModelsSettings, ProfilesSettings, ProvidersSettings } from './settings/SettingsCatalog'
import { KeysSettings, LayoutSettings, LookSettings } from './settings/SettingsLook'
import { SessionPermissionSettings } from './settings/SettingsPermissions'
import { SystemOneSettings } from './settings/SystemOneSettings'
import { OrcaImportSettings } from './settings/OrcaImportSettings'
import {
  ALL_SETTINGS_ITEMS,
  SettingsNav,
  useCompactSettingsNav,
  type SettingsNavSelectionTarget,
} from './settings/SettingsNav'
import {
  clearSettingsDirtySources,
  getSettingsDirtySnapshot,
  SettingsGuardContext,
  useSettingsDirtyState,
  type SettingsGuardOptions,
  type SettingsGuardValue,
} from './settings/settingsGuard'
import './settings/settings-ux.css'

interface PendingSettingsGuard {
  action: () => void
  title?: string
  detail?: string
  confirmLabel?: string
}

export default function SettingsPage() {
  const actions = useStudioActions()
  const section = useStudio((s) => s.settingsSection)
  const { compact, collapsed, setCollapsed } = useCompactSettingsNav()
  const dirtyState = useSettingsDirtyState()
  const mainRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const lastField = useRef<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null>(null)
  const [pendingGuard, setPendingGuard] = useState<PendingSettingsGuard | null>(null)
  const [shortcutFilter, setShortcutFilter] = useState('')
  const [shortcutTarget, setShortcutTarget] = useState<{
    query: string
    detail?: string
    nonce: number
  } | null>(null)
  const shortcutTargetSeq = useRef(0)

  const guard = useCallback<SettingsGuardValue['guard']>(
    (action, options?: SettingsGuardOptions) => {
      if (!getSettingsDirtySnapshot().dirty) {
        action()
        return
      }
      setPendingGuard({
        action,
        title: options?.title,
        detail: options?.detail,
        confirmLabel: options?.confirmLabel,
      })
    },
    [],
  )
  const isDirty = useCallback(() => getSettingsDirtySnapshot().dirty, [])
  const guardValue = useMemo<SettingsGuardValue>(() => ({ guard, isDirty }), [guard, isDirty])
  const requestClose = useCallback(() => {
    guard(() => actions.closePage())
  }, [actions, guard])
  const confirmDiscard = useCallback(() => {
    const pending = pendingGuard
    if (!pending) return
    setPendingGuard(null)
    pending.action()
  }, [pendingGuard])
  const continueEditing = () => {
    setPendingGuard(null)
    const field = lastField.current
    if (!field?.isConnected || field.disabled) return
    if (compact) setCollapsed(true)
    const selection = field instanceof HTMLSelectElement ? null : field.selectionStart
    const end = field instanceof HTMLSelectElement ? null : field.selectionEnd
    // Closing the native dialog first returns focus to the navigation button.
    window.requestAnimationFrame(() => {
      if (!field.isConnected || field.disabled) return
      field.focus()
      if (!(field instanceof HTMLSelectElement) && selection !== null && end !== null) {
        field.setSelectionRange(selection, end)
      }
    })
  }

  // Dirty sources are scoped to the Settings page; leaving it drops any stale flags.
  useEffect(
    () => () => {
      clearSettingsDirtySources()
    },
    [],
  )

  const currentItem = ALL_SETTINGS_ITEMS.find((item) => item.key === section) ?? ALL_SETTINGS_ITEMS[0]!
  const activeKey = currentItem.key

  // Switching sections starts at the top of the pane, matching the prototype.
  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0
  }, [activeKey])

  // In the compact layout the open navigation drawer covers the pane.
  useEffect(() => {
    const main = mainRef.current
    if (!main) return
    if (compact && !collapsed) {
      main.setAttribute('inert', '')
      main.setAttribute('aria-hidden', 'true')
    } else {
      main.removeAttribute('inert')
      main.removeAttribute('aria-hidden')
    }
  }, [compact, collapsed, activeKey])

  const renderContent = (): ReactNode => {
    if (currentItem.external) {
      return (
        <section>
          <h3>{currentItem.label}</h3>
          <div className="pref-group">
            <div className="pref-row">
              <div className="stack flex">
                <b>{currentItem.label}是独立工作区</b>
                <small>该工作区使用整页布局，包含列表、详情与新建表单。</small>
              </div>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  const page = currentItem.external
                  if (page) guard(() => actions.openPage(page))
                }}
              >
                打开{currentItem.label}
              </button>
            </div>
          </div>
        </section>
      )
    }
    switch (activeKey) {
      case 'look':
        return <LookSettings />
      case 'layout':
        return <LayoutSettings />
      case 'keys':
        return (
          <KeysSettings
            filter={shortcutFilter}
            onFilterChange={setShortcutFilter}
            target={shortcutTarget}
          />
        )
      case 'agents':
        return <ProfilesSettings kind="agent" />
      case 'bots':
        return <ProfilesSettings kind="bot" />
      case 'permissions':
        return <SessionPermissionSettings />
      case 'models':
        return <ModelsSettings />
      case 'system-one':
        return <SystemOneSettings />
      case 'providers':
        return <ProvidersSettings />
      case 'orca-import':
        return <OrcaImportSettings />
      case 'ssh':
        return <SshSettings />
      case 'access':
        return <AccessSettings />
      default:
        return <LookSettings />
    }
  }

  const discardLabels = dirtyState.labels.length ? dirtyState.labels : ['当前设置']

  return (
    <SettingsGuardContext.Provider value={guardValue}>
      <PageDialog
        className="preferences"
        title={
          <>
            <span className="settings-title-label">{currentItem.label}</span>
            {dirtyState.dirty ? (
              <span
                className="settings-dirty-badge"
                title={
                  dirtyState.labels.length
                    ? `未保存的更改：${dirtyState.labels.join('、')}`
                    : '有未保存的更改'
                }
              >
                未保存
              </span>
            ) : null}
          </>
        }
        onRequestClose={requestClose}
      >
        <div className="modal-body">
          <div className={`prefs-shell ${collapsed ? 'short-nav' : ''}`}>
            <SettingsNav
              activeKey={activeKey}
              collapsed={collapsed}
              onCollapsedChange={setCollapsed}
              onBack={requestClose}
              onSelect={(item, target: SettingsNavSelectionTarget | undefined) => {
                if (item.external) {
                  const page = item.external
                  guard(() => actions.openPage(page))
                  return
                }
                if (item.key === 'keys' && target?.query) {
                  shortcutTargetSeq.current += 1
                  setShortcutFilter(target.query)
                  setShortcutTarget({
                    query: target.query,
                    detail: target.detail,
                    nonce: shortcutTargetSeq.current,
                  })
                }
                if (item.key === activeKey) {
                  if (compact) setCollapsed(true)
                  return
                }
                guard(() => {
                  actions.setSettingsSection(item.key)
                  if (compact) setCollapsed(true)
                })
              }}
            />

            <div
              className="prefs-main"
              ref={mainRef}
              onFocusCapture={({ target }) => {
                if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement ||
                    (target instanceof HTMLInputElement && target.type !== 'search')) {
                  lastField.current = target
                }
              }}
            >
              <div
                id="prefContent"
                data-page={activeKey}
                key={activeKey}
                ref={contentRef}
                className="page-reveal page-reveal--settings"
              >
                {renderContent()}
              </div>
            </div>
          </div>
        </div>
      </PageDialog>

      {pendingGuard ? (
        <ModalDialog
          title={pendingGuard.title ?? '放弃未保存的更改？'}
          size="narrow"
          className="settings-discard-dialog"
          onClose={continueEditing}
          footer={
            <>
              <button type="button" className="btn" data-initial-focus onClick={continueEditing}>
                继续编辑
              </button>
              <button type="button" className="btn cf-btn-danger" onClick={confirmDiscard}>
                {pendingGuard.confirmLabel ?? '放弃更改'}
              </button>
            </>
          }
        >
          <div className="settings-discard-copy">
            <p>放弃后，以下更改将丢失。</p>
            <ul className="settings-discard-labels">
              {discardLabels.map((label) => (
                <li key={label}>{label}</li>
              ))}
            </ul>
            {pendingGuard.detail ? (
              <p className="settings-discard-detail">{pendingGuard.detail}</p>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}
    </SettingsGuardContext.Provider>
  )
}
