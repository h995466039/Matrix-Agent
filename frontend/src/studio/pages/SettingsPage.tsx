import { useEffect, useRef, type ReactNode } from 'react'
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

export default function SettingsPage() {
  const actions = useStudioActions()
  const section = useStudio((s) => s.settingsSection)
  const { compact, collapsed, setCollapsed } = useCompactSettingsNav()
  const mainRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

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
                onClick={() => actions.openPage(currentItem.external!)}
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

  return (
    <PageDialog className="preferences" title={currentItem.label}>
      <div className="modal-body">
        <div className={`prefs-shell ${collapsed ? 'short-nav' : ''}`}>
          <SettingsNav
            activeKey={activeKey}
            collapsed={collapsed}
            onCollapsedChange={setCollapsed}
            onBack={actions.closePage}
            onSelect={(item) => {
              if (item.external) {
                actions.openPage(item.external)
                return
              }
              actions.setSettingsSection(item.key)
              if (compact) setCollapsed(true)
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
  )
}
