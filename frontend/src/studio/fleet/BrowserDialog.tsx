import { useEffect, useState } from 'react'
import BrowserWorkbench from '../tools/BrowserWorkbench'
import WorkspaceBrowserWorkbench from '../browser/WorkspaceBrowserWorkbench'
import { ModalDialog } from '../components/ui'

export interface FleetBrowserTarget {
  browserId: string
  title: string
  url: string
  state: string
  tabCount?: number
  runtime?: string
  runtimeVersion?: string | null
  profileId?: string | null
  conversationId?: string | null
  workspaceId?: string | null
  workspaceName?: string
  projectId?: string | null
}

export default function BrowserDialog({
  browser,
  onClose,
  onBrowserClosed,
}: {
  browser: FleetBrowserTarget
  onClose: () => void
  onBrowserClosed?: () => void
}) {
  const hasConversation = Boolean(browser.conversationId)
  const [liveTitle, setLiveTitle] = useState(browser.title)

  useEffect(() => {
    setLiveTitle(browser.title)
  }, [browser.browserId, browser.title])

  return (
    <ModalDialog
      title={liveTitle || browser.title || '内嵌浏览器'}
      subtitle={`${browser.workspaceName ? `${browser.workspaceName} · ` : ''}${browser.browserId}`}
      size="wide"
      className="cf-dialog--browser"
      onClose={onClose}
      footer={
        <button type="button" className="btn" onClick={onClose}>
          关闭
        </button>
      }
    >
      <div className="cf-embedded-browser">
        {hasConversation ? (
          <BrowserWorkbench conversationId={browser.conversationId ?? null} />
        ) : (
          <WorkspaceBrowserWorkbench
            key={browser.browserId}
            browserId={browser.browserId}
            workspaceId={browser.workspaceId ?? null}
            onClosed={onBrowserClosed}
            onTitleChange={setLiveTitle}
          />
        )}
      </div>
    </ModalDialog>
  )
}
