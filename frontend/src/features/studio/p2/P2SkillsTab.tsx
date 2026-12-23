import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { p2Api, p2ErrorText, t } from './p2Api'
import type { SkillCandidate, SkillItem, SkillValidateResult } from './p2Api'
import {
  CheckField,
  ErrorNotice,
  Field,
  Hint,
  JsonBlock,
  LoadingLine,
  Notice,
  useAction,
  useNotify,
} from './p2Shared'
import type { P2TabProps } from './p2Shared'

const SKILL_FILTERS = [
  'all',
  'available',
  'unavailable',
  'installed',
  'builtin',
  'local',
  'import',
  'project',
  'global',
  'disabled',
  'enabled',
] as const

const SKILL_MD_PLACEHOLDER = `---
name: deploy-check
description: Check deployment readiness before release
---
1. Confirm the target branch and commit.
2. List failing checks and required manual approvals.`

export function P2SkillsTab({ locale, conversationId, onChanged }: P2TabProps) {
  const notify = useNotify(onChanged)
  const action = useAction(locale)
  const [items, setItems] = useState<SkillItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<string>('all')
  const [applied, setApplied] = useState({ q: '', filter: 'all' })

  const [candidates, setCandidates] = useState<SkillCandidate[] | null>(null)
  const [source, setSource] = useState('')
  const [fileName, setFileName] = useState('SKILL.md')
  const [validation, setValidation] = useState<SkillValidateResult | null>(null)

  const [formKey, setFormKey] = useState('')
  const [formName, setFormName] = useState('')
  const [formDescription, setFormDescription] = useState('')
  const [formBody, setFormBody] = useState('')
  const [formEnabled, setFormEnabled] = useState(true)
  const [confirmDelete, setConfirmDelete] = useState('')

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      try {
        const result = await p2Api.listSkills(conversationId, {
          q: applied.q,
          filter: applied.filter,
        })
        setItems(Array.isArray(result.items) ? result.items : [])
        setLoadError('')
      } catch (caught) {
        setLoadError(p2ErrorText(caught, locale))
      } finally {
        if (!quiet) setLoading(false)
      }
    },
    [applied, conversationId, locale],
  )

  useEffect(() => {
    void load()
  }, [load])

  const submitSearch = (event: FormEvent) => {
    event.preventDefault()
    setApplied({ q: query, filter })
  }

  const discover = () => {
    void action.run('discover', async () => {
      const result = await p2Api.discoverSkills()
      setCandidates(Array.isArray(result.items) ? result.items : [])
      return t(locale, `发现 ${result.items?.length ?? 0} 个可安装技能。`, `Discovered ${result.items?.length ?? 0} installable skills.`)
    })
  }

  const install = (candidate: SkillCandidate) => {
    void action.run(`install-${candidate.candidateId}`, async () => {
      const result = await p2Api.installSkill(candidate.candidateId, candidate.digest)
      setCandidates((prev) =>
        prev ? prev.filter((entry) => entry.candidateId !== candidate.candidateId) : prev,
      )
      await load(true)
      notify()
      return t(locale, `已安装技能 ${result.item.name} (${result.item.key})。`, `Installed skill ${result.item.name} (${result.item.key}).`)
    })
  }

  const validate = (event: FormEvent) => {
    event.preventDefault()
    if (!source.trim()) {
      action.setError(t(locale, '请粘贴 SKILL.md 源文本。', 'Paste SKILL.md source text first.'))
      return
    }
    void action.run('validate', async () => {
      const result = await p2Api.validateSkill(source, fileName)
      setValidation(result)
      return t(locale, '校验通过，已解析技能预览。', 'Validation passed; parsed preview is ready.')
    })
  }

  const applyParsed = () => {
    if (!validation) return
    const parsed = validation.parsed
    if (typeof parsed.key === 'string') setFormKey(parsed.key)
    if (typeof parsed.name === 'string') setFormName(parsed.name)
    if (typeof parsed.description === 'string') setFormDescription(parsed.description)
    if (typeof parsed.body === 'string') setFormBody(parsed.body)
    action.setNotice(t(locale, '已将解析字段填入保存表单。', 'Copied parsed fields into the save form.'))
  }

  const submitCreate = (event: FormEvent) => {
    event.preventDefault()
    const key = formKey.trim()
    const name = formName.trim()
    const description = formDescription.trim()
    if (!key || !name || !description || !formBody.trim()) {
      action.setError(
        t(
          locale,
          '保存技能需要填写 key、name、description 与正文。',
          'Saving a skill requires key, name, description and body.',
        ),
      )
      return
    }
    void action.run('create', async () => {
      const result = await p2Api.createSkill({
        key,
        name,
        description,
        body: formBody,
        enabled: formEnabled,
      })
      setFormKey('')
      setFormName('')
      setFormDescription('')
      setFormBody('')
      setFormEnabled(true)
      await load(true)
      notify()
      return t(locale, `已创建技能 ${result.item.name} (${result.item.key})。`, `Created skill ${result.item.name} (${result.item.key}).`)
    })
  }

  const toggle = (item: SkillItem) => {
    void action.run(`toggle-${item.id}`, async () => {
      const result = await p2Api.patchSkill(item.id, {
        expectedVersion: item.version,
        enabled: !item.enabled,
      })
      await load(true)
      notify()
      return result.item.enabled
        ? t(locale, `已启用 ${result.item.name}。`, `Enabled ${result.item.name}.`)
        : t(locale, `已停用 ${result.item.name}。`, `Disabled ${result.item.name}.`)
    })
  }

  const remove = (item: SkillItem) => {
    if (confirmDelete !== item.id) {
      setConfirmDelete(item.id)
      return
    }
    setConfirmDelete('')
    void action.run(`delete-${item.id}`, async () => {
      await p2Api.deleteSkill(item.id, item.version)
      await load(true)
      notify()
      return t(locale, `已删除技能 ${item.name}。`, `Deleted skill ${item.name}.`)
    })
  }

  const busy = action.busy !== ''

  return (
    <div className="studio-p2-stack">
      {action.error ? (
        <ErrorNotice message={action.error} />
      ) : action.notice ? (
        <Notice message={action.notice} />
      ) : null}

      <section className="studio-p2-card">
        <div className="studio-p2-card-head">
          <h3>{t(locale, `技能 (${items.length})`, `Skills (${items.length})`)}</h3>
          <form className="studio-p2-row studio-p2-row-end" onSubmit={submitSearch}>
            <label className="studio-p2-inline-field">
              <span>{t(locale, '搜索', 'Search')}</span>
              <input
                type="search"
                value={query}
                placeholder={t(locale, 'key / 名称 / 描述', 'key / name / description')}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <label className="studio-p2-inline-field">
              <span>{t(locale, '筛选', 'Filter')}</span>
              <select value={filter} onChange={(event) => setFilter(event.target.value)}>
                {SKILL_FILTERS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="studio-p2-btn">
              {t(locale, '查询', 'Search')}
            </button>
          </form>
        </div>
        <ErrorNotice message={loadError} />
        {loading && items.length === 0 ? (
          <LoadingLine>{t(locale, '加载技能列表中…', 'Loading skills…')}</LoadingLine>
        ) : items.length === 0 ? (
          <Hint>{t(locale, '没有匹配的技能。', 'No matching skills.')}</Hint>
        ) : (
          <div className="studio-p2-table-wrap">
            <table className="studio-p2-table">
              <thead>
                <tr>
                  <th>{t(locale, '技能', 'Skill')}</th>
                  <th>{t(locale, '说明', 'Description')}</th>
                  <th>{t(locale, '来源', 'Origin')}</th>
                  <th>{t(locale, '状态', 'Status')}</th>
                  <th>{t(locale, '操作', 'Actions')}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.name}</strong>
                      <div>
                        <code className="studio-p2-code">{item.key}</code>
                      </div>
                      <div className="studio-p2-muted">
                        {item.id} · v{item.version}
                      </div>
                    </td>
                    <td>{item.description}</td>
                    <td>
                      <span className="studio-p2-tag">{item.origin}</span>
                    </td>
                    <td>
                      <div className="studio-p2-tags">
                        <span
                          className={`studio-p2-tag ${item.enabled ? 'studio-p2-tag-ok' : 'studio-p2-tag-warn'}`}
                        >
                          {item.enabled ? t(locale, '已启用', 'enabled') : t(locale, '已停用', 'disabled')}
                        </span>
                        <span
                          className={`studio-p2-tag ${item.available === false ? 'studio-p2-tag-danger' : 'studio-p2-tag-ok'}`}
                        >
                          {item.available === false
                            ? t(locale, '不可用', 'unavailable')
                            : t(locale, '可用', 'available')}
                        </span>
                      </div>
                      {item.reason ? <div className="studio-p2-hint">{item.reason}</div> : null}
                    </td>
                    <td>
                      <div className="studio-p2-row">
                        <button
                          type="button"
                          className="studio-p2-btn"
                          disabled={busy}
                          onClick={() => toggle(item)}
                        >
                          {item.enabled ? t(locale, '停用', 'Disable') : t(locale, '启用', 'Enable')}
                        </button>
                        {item.origin === 'builtin' ? (
                          <span className="studio-p2-hint">{t(locale, '内置项仅可停用', 'Built-in')}</span>
                        ) : (
                          <button
                            type="button"
                            className="studio-p2-btn studio-p2-btn-danger"
                            disabled={busy}
                            onClick={() => remove(item)}
                          >
                            {confirmDelete === item.id
                              ? t(locale, '确认删除', 'Confirm delete')
                              : t(locale, '删除', 'Delete')}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="studio-p2-card">
        <div className="studio-p2-card-head">
          <h3>{t(locale, '发现目录技能', 'Discover catalog skills')}</h3>
          <button type="button" className="studio-p2-btn" disabled={busy} onClick={discover}>
            {action.busy === 'discover'
              ? t(locale, '发现中…', 'Discovering…')
              : t(locale, '发现技能', 'Discover skills')}
          </button>
        </div>
        {candidates === null ? (
          <Hint>
            {t(
              locale,
              '从已批准目录发现可安装的技能；已安装的条目会被排除。',
              'Discover installable skills from the approved catalog; already installed entries are excluded.',
            )}
          </Hint>
        ) : candidates.length === 0 ? (
          <Hint>{t(locale, '目录中没有新的可安装技能。', 'No new catalog skills to install.')}</Hint>
        ) : (
          <ul className="studio-p2-list">
            {candidates.map((candidate) => (
              <li key={candidate.candidateId} className="studio-p2-item">
                <div className="studio-p2-item-main">
                  <div>
                    <strong>{candidate.name}</strong>{' '}
                    <code className="studio-p2-code">{candidate.key}</code>
                  </div>
                  <div className="studio-p2-muted">
                    {candidate.candidateId} · digest {candidate.digest.slice(0, 16)}…
                  </div>
                  <p className="studio-p2-p">{candidate.description}</p>
                </div>
                <button
                  type="button"
                  className="studio-p2-btn studio-p2-btn-primary"
                  disabled={busy}
                  onClick={() => install(candidate)}
                >
                  {action.busy === `install-${candidate.candidateId}`
                    ? t(locale, '安装中…', 'Installing…')
                    : t(locale, '安装', 'Install')}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="studio-p2-grid-2">
        <section className="studio-p2-card">
          <h3>{t(locale, '导入 SKILL.md 并校验', 'Import & validate SKILL.md')}</h3>
          <form className="studio-p2-stack" onSubmit={validate}>
            <Field label={t(locale, '文件名（可选）', 'File name (optional)')}>
              <input
                type="text"
                value={fileName}
                placeholder="SKILL.md"
                onChange={(event) => setFileName(event.target.value)}
              />
            </Field>
            <Field label={t(locale, 'SKILL.md 源文本', 'SKILL.md source')}>
              <textarea
                rows={7}
                value={source}
                placeholder={SKILL_MD_PLACEHOLDER}
                onChange={(event) => setSource(event.target.value)}
              />
            </Field>
            <div className="studio-p2-row">
              <button type="submit" className="studio-p2-btn" disabled={busy}>
                {action.busy === 'validate'
                  ? t(locale, '校验中…', 'Validating…')
                  : t(locale, '校验源文本', 'Validate source')}
              </button>
            </div>
          </form>
          {validation ? (
            <div className="studio-p2-stack studio-p2-subsection">
              <div className="studio-p2-row">
                <span className="studio-p2-tag studio-p2-tag-ok">
                  {validation.valid ? t(locale, '校验通过', 'valid') : t(locale, '无效', 'invalid')}
                </span>
                <button type="button" className="studio-p2-btn" onClick={applyParsed}>
                  {t(locale, '填入保存表单', 'Use in save form')}
                </button>
              </div>
              <JsonBlock label={t(locale, '解析字段', 'Parsed fields')} value={validation.parsed} />
              <div>
                <div className="studio-p2-json-label">{t(locale, '规范化预览', 'Normalized preview')}</div>
                <pre className="studio-p2-pre">{validation.preview}</pre>
              </div>
            </div>
          ) : null}
        </section>

        <section className="studio-p2-card">
          <h3>{t(locale, '保存技能（表单）', 'Save skill (form)')}</h3>
          <form className="studio-p2-stack" onSubmit={submitCreate}>
            <div className="studio-p2-grid-2">
              <Field label={t(locale, '命令名 key', 'Key')}>
                <input
                  type="text"
                  value={formKey}
                  placeholder="deploy-check"
                  onChange={(event) => setFormKey(event.target.value)}
                />
              </Field>
              <Field label={t(locale, '显示名', 'Name')}>
                <input
                  type="text"
                  value={formName}
                  placeholder={t(locale, '发布前检查', 'Release check')}
                  onChange={(event) => setFormName(event.target.value)}
                />
              </Field>
            </div>
            <Field label={t(locale, '描述', 'Description')}>
              <input
                type="text"
                value={formDescription}
                placeholder={t(locale, '一句话说明技能用途', 'One-line skill summary')}
                onChange={(event) => setFormDescription(event.target.value)}
              />
            </Field>
            <Field label={t(locale, '正文指令', 'Body instructions')}>
              <textarea
                rows={4}
                value={formBody}
                placeholder={t(locale, '技能步骤与约束…', 'Skill steps and constraints…')}
                onChange={(event) => setFormBody(event.target.value)}
              />
            </Field>
            <CheckField
              label={t(locale, '保存后立即启用', 'Enable after saving')}
              checked={formEnabled}
              onChange={setFormEnabled}
            />
            <div className="studio-p2-row">
              <button type="submit" className="studio-p2-btn studio-p2-btn-primary" disabled={busy}>
                {action.busy === 'create'
                  ? t(locale, '保存中…', 'Saving…')
                  : t(locale, '保存技能', 'Save skill')}
              </button>
            </div>
          </form>
        </section>
      </div>
    </div>
  )
}
