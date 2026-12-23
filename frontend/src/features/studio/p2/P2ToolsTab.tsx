import { useCallback, useEffect, useState } from 'react'
import { p2Api, p2ErrorText, t } from './p2Api'
import type { ConversationMemberLite } from './p2Api'
import { ErrorNotice, Hint } from './p2Shared'
import type { P2TabProps } from './p2Shared'
import { P2ExcerptSection, P2ProjectSection, P2TerminalSection } from './P2DockSections'
import { P2BrowserSection } from './P2BrowserSection'
import { P2GitSection } from './P2GitSection'
import { P2SshSection } from './P2SshSection'

type ToolSectionKey = 'project' | 'terminal' | 'git' | 'ssh' | 'browser' | 'excerpt'

const TOOL_SECTIONS: Array<{ key: ToolSectionKey; zh: string; en: string }> = [
  { key: 'project', zh: '项目动作', en: 'Project actions' },
  { key: 'terminal', zh: '终端', en: 'Terminal' },
  { key: 'git', zh: 'Git', en: 'Git' },
  { key: 'ssh', zh: 'SSH', en: 'SSH' },
  { key: 'browser', zh: '浏览器', en: 'Browser' },
  { key: 'excerpt', zh: '摘录', en: 'Excerpts' },
]

function memberLabel(member: ConversationMemberLite): string {
  const name = member.projectName ?? member.projectCode ?? member.projectId
  return `${name} (${member.projectId})`
}

export function P2ToolsTab({
  locale,
  conversationId,
  conversationRevision,
  onChanged,
}: P2TabProps) {
  const [section, setSection] = useState<ToolSectionKey>('project')
  const [members, setMembers] = useState<ConversationMemberLite[]>([])
  const [membersLoading, setMembersLoading] = useState(true)
  const [membersError, setMembersError] = useState('')
  const [projectId, setProjectId] = useState('')

  const loadMembers = useCallback(async () => {
    setMembersLoading(true)
    try {
      const list = await p2Api.getConversationMembers(conversationId)
      setMembers(list)
      setProjectId((prev) =>
        list.some((member) => member.projectId === prev) ? prev : (list[0]?.projectId ?? ''),
      )
      setMembersError('')
    } catch (caught) {
      setMembersError(p2ErrorText(caught, locale))
    } finally {
      setMembersLoading(false)
    }
  }, [conversationId, locale])

  useEffect(() => {
    void loadMembers()
  }, [loadMembers])

  const selectedProject = projectId.trim()

  return (
    <div className="studio-p2-stack">
      <section className="studio-p2-card studio-p2-scope-bar">
        <div className="studio-p2-row studio-p2-row-between">
          <div className="studio-p2-row">
            <strong>{t(locale, '项目范围', 'Project scope')}</strong>
            {membersLoading ? (
              <span className="studio-p2-muted">{t(locale, '加载会话成员中…', 'Loading conversation members…')}</span>
            ) : members.length > 0 ? (
              <select
                aria-label={t(locale, '选择项目', 'Select project')}
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
              >
                {members.map((member) => (
                  <option key={member.projectId} value={member.projectId}>
                    {memberLabel(member)}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                aria-label={t(locale, '项目 ID', 'Project ID')}
                value={projectId}
                placeholder="PRJ-..."
                onChange={(event) => setProjectId(event.target.value)}
              />
            )}
            <button
              type="button"
              className="studio-p2-btn"
              disabled={membersLoading}
              onClick={() => void loadMembers()}
            >
              {t(locale, '刷新成员', 'Reload members')}
            </button>
          </div>
          <span className="studio-p2-muted">
            {t(locale, '会话修订', 'conversation rev')} {conversationRevision}
          </span>
        </div>
        <ErrorNotice message={membersError} />
        {!membersLoading && !membersError && members.length === 0 ? (
          <Hint>
            {t(
              locale,
              '会话暂无关联项目（或成员接口不可用）；项目动作、SSH 与 Git 需要项目范围，可在上方手动填写项目 ID。',
              'No conversation projects found (or members unavailable); project actions, SSH and Git need a scope, so enter a project ID above.',
            )}
          </Hint>
        ) : null}
      </section>

      <div
        className="studio-p2-subtabs"
        role="tablist"
        aria-label={t(locale, '工具分区', 'Tool sections')}
      >
        {TOOL_SECTIONS.map((entry) => (
          <button
            key={entry.key}
            type="button"
            role="tab"
            aria-selected={section === entry.key}
            className={`studio-p2-subtab ${section === entry.key ? 'studio-p2-is-active' : ''}`}
            onClick={() => setSection(entry.key)}
          >
            {t(locale, entry.zh, entry.en)}
          </button>
        ))}
      </div>

      <div
        className="studio-p2-tabpanel"
        role="tabpanel"
        aria-label={t(
          locale,
          TOOL_SECTIONS.find((entry) => entry.key === section)?.zh ?? '',
          TOOL_SECTIONS.find((entry) => entry.key === section)?.en ?? '',
        )}
      >
        {section === 'project' ? (
          <P2ProjectSection
            locale={locale}
            conversationId={conversationId}
            projectId={selectedProject}
            onChanged={onChanged}
          />
        ) : null}
        {section === 'terminal' ? (
          <P2TerminalSection
            locale={locale}
            conversationId={conversationId}
            projectId={selectedProject}
            onChanged={onChanged}
          />
        ) : null}
        {section === 'git' ? (
          <P2GitSection
            locale={locale}
            conversationId={conversationId}
            projectId={selectedProject}
            onChanged={onChanged}
          />
        ) : null}
        {section === 'ssh' ? (
          <P2SshSection
            locale={locale}
            conversationId={conversationId}
            projectId={selectedProject}
            onChanged={onChanged}
          />
        ) : null}
        {section === 'browser' ? (
          <P2BrowserSection
            locale={locale}
            conversationId={conversationId}
            projectId={selectedProject}
            onChanged={onChanged}
          />
        ) : null}
        {section === 'excerpt' ? (
          <P2ExcerptSection
            locale={locale}
            conversationId={conversationId}
            projectId={selectedProject}
            onChanged={onChanged}
          />
        ) : null}
      </div>
    </div>
  )
}
