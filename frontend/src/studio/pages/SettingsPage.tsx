import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ModalDialog } from '../components/ui'
import { useStudio, useStudioActions } from '../store'
import SshSettings from '../tools/SshSettings'
import { PageDialog } from './ui'
import { AccessSettings } from './settings/SettingsAccess'
import { ModelsSettings, ProfilesSettings, ProvidersSettings } from './settings/SettingsCatalog'
import { KeysSettings, LayoutSettings, LookSettings } from './settings/SettingsLook'
import { SessionPermissionSettings } from './settings/SettingsPermissions'
import { OrcaImportSettings } from './settings/OrcaImportSettings'
import {
  ALL_SETTINGS_ITEMS,
  SettingsNav,
  useCompactSettingsNav,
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
  const [pendingGuard, setPendingGuard] = useState<PendingSettingsGuard | null>(null)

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
        return <KeysSettings />
      case 'agents':
        return <ProfilesSettings kind="agent" />
      case 'bots':
        return <ProfilesSettings kind="bot" />
      case 'permissions':
        return <SessionPermissionSettings />
      case 'models':
        return <ModelsSettings />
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
              onSelect={(item) => {
                if (item.external) {
                  const page = item.external
                  guard(() => actions.openPage(page))
                  return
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

            <div className="prefs-main" ref={mainRef}>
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
          onClose={() => setPendingGuard(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setPendingGuard(null)}>
                继续编辑
              </button>
              <button type="button" className="btn cf-btn-danger" onClick={confirmDiscard}>
                {pendingGuard.confirmLabel ?? '放弃更改'}
              </button>
            </>
          }
        >
          <div className="settings-discard-copy">
            <p>以下设置包含尚未保存的更改，放弃后这些修改将丢失：</p>
            <ul className="settings-discard-labels">
              {discardLabels.map((label) => (
                <li key={label}>{label}</li>
              ))}
            </ul>
            {pendingGuard.detail ? (
              <p className="settings-discard-detail">{pendingGuard.detail}</p>
            ) : null}
            <p className="settings-discard-hint">
              选择“继续编辑”可返回当前设置；选择“放弃更改”将继续执行刚才的操作。
            </p>
          </div>
        </ModalDialog>
      ) : null}
    </SettingsGuardContext.Provider>
  )
}
