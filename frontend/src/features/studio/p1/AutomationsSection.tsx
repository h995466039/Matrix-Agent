import { useCallback, useEffect, useState } from 'react'
import {
  createStudioAutomation,
  listStudioAutomationRuns,
  listStudioAutomations,
  p1ErrorMessage,
  runStudioAutomation,
  type P1AutomationItem,
  type P1AutomationRun,
  type P1AutomationSchedule,
  type P1CreateAutomationBody,
  type P1Projection,
  type P1ProjectionMember,
  type P1TargetKey,
} from './p1Api'
import {
  CheckField,
  ErrorNotice,
  Field,
  LoadingLine,
  OkNotice,
  Section,
  StateBadge,
  compactPreview,
  formatStamp,
  parseNonNegativeInt,
  parsePositiveInt,
  t,
  useWriteKey,
  type P1Locale,
} from './p1Ui'

const EMPTY_MEMBERS: P1ProjectionMember[] = []

const OWNER_OPTIONS: Array<{ value: string; key: P1TargetKey }> = [
  { value: 'bot:bot-release:1', key: { kind: 'bot', id: 'bot-release', version: 1 } },
  { value: 'agent:ag-qh:1', key: { kind: 'agent', id: 'ag-qh', version: 1 } },
]

const SCHEDULES: P1AutomationSchedule[] = ['weekdays', 'daily', 'weekly', 'hourly', 'custom', 'manual']
const WEEKDAY_LABELS = ['0 Sun', '1 Mon', '2 Tue', '3 Wed', '4 Thu', '5 Fri', '6 Sat', '7 Sun']
const AT_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

function formatTargetKey(target: P1TargetKey | null | undefined): string {
  if (!target) return '—'
  return `${target.kind}:${target.id}@${target.version}`
}

interface AutomationsSectionProps {
  locale: P1Locale
  projection: P1Projection | null
}

export function AutomationsSection({ locale, projection }: AutomationsSectionProps) {
  const members = projection?.members ?? EMPTY_MEMBERS

  const [items, setItems] = useState<P1AutomationItem[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState('')

  const loadList = useCallback(async () => {
    setListLoading(true)
    setListError('')
    try {
      const data = await listStudioAutomations()
      setItems(Array.isArray(data.items) ? data.items : [])
    } catch (caught) {
      setListError(p1ErrorMessage(caught, locale))
    } finally {
      setListLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void loadList()
  }, [loadList])

  // Create form.
  const [name, setName] = useState('')
  const [ownerValue, setOwnerValue] = useState(OWNER_OPTIONS[0].value)
  const [projectChoice, setProjectChoice] = useState<Record<string, boolean>>({})
  const [instruction, setInstruction] = useState('')
  const [schedule, setSchedule] = useState<P1AutomationSchedule>('weekdays')
  const [at, setAt] = useState('09:30')
  const [weekday, setWeekday] = useState('1')
  const [rrule, setRrule] = useState('')
  const [timeZone, setTimeZone] = useState('Asia/Shanghai')
  const [precheckCommand, setPrecheckCommand] = useState('')
  const [timeoutSec, setTimeoutSec] = useState('60')
  const [reuse, setReuse] = useState(true)
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState('')
  const [createOk, setCreateOk] = useState('')
  const createKey = useWriteKey()

  async function submitCreate() {
    const nameValue = name.trim()
    const instructionValue = instruction.trim()
    const atValue = at.trim()
    const rruleValue = rrule.trim()
    const zoneValue = timeZone.trim()
    if (!nameValue || !instructionValue) {
      setCreateError(t(locale, 'name 和 instruction 均为必填。', 'name and instruction are required.'))
      return
    }
    if (schedule === 'custom') {
      if (!rruleValue) {
        setCreateError(
          t(locale, 'custom 调度必须填写 rrule（RFC 5545 RRULE）。', 'custom schedules require an RFC 5545 rrule.'),
        )
        return
      }
    } else if (!AT_PATTERN.test(atValue)) {
      setCreateError(t(locale, 'at 必须为 HH:MM（24 小时制）。', 'at must be HH:MM (24-hour).'))
      return
    }
    if (!zoneValue) {
      setCreateError(t(locale, 'timeZone 必填（IANA 时区）。', 'timeZone is required (IANA zone).'))
      return
    }
    const timeout = parsePositiveInt(timeoutSec)
    if (timeout === null || timeout > 3600) {
      setCreateError(t(locale, 'timeout 必须在 1–3600 秒之间。', 'timeout must be between 1 and 3600 seconds.'))
      return
    }
    let weekdayValue: number | undefined
    if (schedule === 'weekly') {
      const parsedWeekday = parseNonNegativeInt(weekday)
      if (parsedWeekday === null || parsedWeekday > 7) {
        setCreateError(t(locale, 'weekday 必须在 0–7 之间（weekly 必填）。', 'weekday must be 0–7 (required for weekly).'))
        return
      }
      weekdayValue = parsedWeekday
    }
    const owner = OWNER_OPTIONS.find(option => option.value === ownerValue)?.key ?? OWNER_OPTIONS[0].key
    const projectIds = members
      .filter(member => projectChoice[member.projectId] ?? true)
      .map(member => member.projectId)
    const precheckValue = precheckCommand.trim()
    const body: P1CreateAutomationBody = {
      name: nameValue,
      owner,
      projectIds,
      instruction: instructionValue,
      schedule,
      ...(schedule === 'custom' ? { rrule: rruleValue } : { at: atValue }),
      ...(schedule === 'weekly' ? { weekday: weekdayValue } : {}),
      timeZone: zoneValue,
      enabled: true,
      ...(precheckValue ? { precheck: { command: precheckValue } } : {}),
      timeout,
      reuse,
    }
    setCreateBusy(true)
    setCreateError('')
    setCreateOk('')
    try {
      const result = await createStudioAutomation(body, createKey.keyFor(JSON.stringify(body)))
      createKey.reset()
      const item = result.item
      setItems(prev => [item, ...prev.filter(existing => existing.id !== item.id)])
      setCreateOk(
        t(
          locale,
          `已创建定时任务 ${item.id}（v${item.version}），下次运行 ${formatStamp(item.nextRunAt)}。`,
          `Automation ${item.id} created (v${item.version}); next run ${formatStamp(item.nextRunAt)}.`,
        ),
      )
      setName('')
      setInstruction('')
    } catch (caught) {
      setCreateError(p1ErrorMessage(caught, locale))
    } finally {
      setCreateBusy(false)
    }
  }

  // Run + history.
  const [runBusy, setRunBusy] = useState('')
  const [runError, setRunError] = useState('')
  const [runOk, setRunOk] = useState('')
  const runKey = useWriteKey()
  const [openRunsFor, setOpenRunsFor] = useState('')
  const [runs, setRuns] = useState<P1AutomationRun[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [runsError, setRunsError] = useState('')

  const loadRuns = useCallback(
    async (automationId: string) => {
      setOpenRunsFor(automationId)
      setRunsLoading(true)
      setRunsError('')
      try {
        const data = await listStudioAutomationRuns(automationId)
        setRuns(Array.isArray(data.items) ? data.items : [])
      } catch (caught) {
        setRuns([])
        setRunsError(p1ErrorMessage(caught, locale))
      } finally {
        setRunsLoading(false)
      }
    },
    [locale],
  )

  async function triggerRun(item: P1AutomationItem, dryRun: boolean) {
    const body = { expectedVersion: item.version, dryRun }
    setRunBusy(`${item.id}:${dryRun ? 'dry' : 'formal'}`)
    setRunError('')
    setRunOk('')
    try {
      const result = await runStudioAutomation(
        item.id,
        body,
        runKey.keyFor(JSON.stringify([item.id, body])),
      )
      runKey.reset()
      setRunOk(
        t(
          locale,
          `${dryRun ? '试跑' : '正式运行'} ${item.name}：runId=${result.runId}，state=${result.state}${result.error ? `，error=${result.error}` : ''}。`,
          `${dryRun ? 'Preview' : 'Formal run'} ${item.name}: runId=${result.runId}, state=${result.state}${result.error ? `, error=${result.error}` : ''}.`,
        ),
      )
      await loadRuns(item.id)
      if (!dryRun) void loadList()
    } catch (caught) {
      setRunError(p1ErrorMessage(caught, locale))
    } finally {
      setRunBusy('')
    }
  }

  const openItem = openRunsFor ? items.find(item => item.id === openRunsFor) ?? null : null

  return (
    <div className="studio-p1-stack">
      <Section
        title={t(locale, '定时任务 Automations', 'Automations')}
        subtitle={t(
          locale,
          'POST /studio/automations：at 为 HH:MM，timeZone 为 IANA 时区；手动运行传 {expectedVersion, dryRun}。',
          'POST /studio/automations: at is HH:MM and timeZone is an IANA zone; manual runs send {expectedVersion, dryRun}.',
        )}
      >
        <div className="studio-p1-grid">
          <Field label={t(locale, '名称 name', 'Name')}>
            <input value={name} onChange={event => setName(event.target.value)} placeholder={t(locale, '例如：工作日回归简报', 'e.g. Weekday regression brief')} />
          </Field>
          <Field label="owner">
            <select value={ownerValue} onChange={event => setOwnerValue(event.target.value)}>
              {OWNER_OPTIONS.map(option => (
                <option key={option.value} value={option.value}>
                  {option.value}
                </option>
              ))}
            </select>
          </Field>
          <Field label="schedule">
            <select
              value={schedule}
              onChange={event => setSchedule(event.target.value as P1AutomationSchedule)}
            >
              {SCHEDULES.map(option => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </Field>
          {schedule === 'custom' ? (
            <Field
              label="rrule (RFC 5545)"
              hint={t(
                locale,
                '例如 FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0；支持 YEARLY/MONTHLY/WEEKLY/DAILY/HOURLY、INTERVAL、COUNT、UNTIL 等。',
                'e.g. FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0; supports YEARLY/MONTHLY/WEEKLY/DAILY/HOURLY, INTERVAL, COUNT, UNTIL.',
              )}
              className="studio-p1-field--wide"
            >
              <input value={rrule} onChange={event => setRrule(event.target.value)} placeholder="FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0" />
            </Field>
          ) : (
            <Field label="at (HH:MM)" hint={t(locale, 'manual/hourly 也需要合法 HH:MM。', 'manual/hourly still require a valid HH:MM.')}>
              <input type="time" value={at} onChange={event => setAt(event.target.value)} />
            </Field>
          )}
          {schedule === 'weekly' ? (
            <Field label="weekday (0–7)">
              <select value={weekday} onChange={event => setWeekday(event.target.value)}>
                {WEEKDAY_LABELS.map((label, index) => (
                  <option key={label} value={String(index)}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field label="timeZone">
            <input value={timeZone} onChange={event => setTimeZone(event.target.value)} placeholder="Asia/Shanghai" />
          </Field>
          <Field label="timeout (1–3600 s)">
            <input
              type="number"
              min={1}
              max={3600}
              value={timeoutSec}
              onChange={event => setTimeoutSec(event.target.value)}
            />
          </Field>
          <Field
            label={t(locale, 'precheck command（可选）', 'precheck command (optional)')}
            hint={t(locale, '留空则不设置 precheck；试跑跳过预检。', 'Leave empty for no precheck; dry runs skip precheck.')}
          >
            <input
              value={precheckCommand}
              onChange={event => setPrecheckCommand(event.target.value)}
              placeholder="echo ok"
            />
          </Field>
          <Field
            label={t(locale, 'instruction', 'instruction')}
            className="studio-p1-field--wide"
          >
            <textarea
              rows={2}
              value={instruction}
              onChange={event => setInstruction(event.target.value)}
              placeholder={t(locale, '每次运行给执行者的指令（1–4000 字符）', 'Instruction for each run (1–4000 chars)')}
            />
          </Field>
        </div>

        <fieldset className="studio-p1-fieldset">
          <legend>{t(locale, '项目（来自会话成员）', 'Projects (from conversation members)')}</legend>
          {members.length === 0 ? (
            <p className="studio-p1-empty">{t(locale, '会话投影尚未加载成员项目。', 'Conversation member projects are not loaded yet.')}</p>
          ) : (
            <div className="studio-p1-checks">
              {members.map(member => (
                <CheckField
                  key={member.projectId}
                  label={`${member.projectCode} · ${member.projectName} (${member.projectId})`}
                  checked={projectChoice[member.projectId] ?? true}
                  onChange={checked => setProjectChoice(prev => ({ ...prev, [member.projectId]: checked }))}
                />
              ))}
            </div>
          )}
        </fieldset>

        <div className="studio-p1-actions">
          <CheckField
            label={t(locale, 'reuse（复用上次会话）', 'reuse (reuse prior conversation)')}
            checked={reuse}
            onChange={setReuse}
          />
          <button
            type="button"
            className="studio-p1-btn studio-p1-btn--primary"
            onClick={() => void submitCreate()}
            disabled={createBusy}
          >
            {createBusy ? t(locale, '创建中…', 'Creating…') : t(locale, '创建定时任务', 'Create automation')}
          </button>
        </div>
        <ErrorNotice message={createError} />
        <OkNotice message={createOk} />

        <div className="studio-p1-subhead-row">
          <h4 className="studio-p1-subhead">{t(locale, '已定义定时任务', 'Defined automations')}</h4>
          <button type="button" className="studio-p1-btn" onClick={() => void loadList()} disabled={listLoading}>
            {listLoading ? t(locale, '刷新中…', 'Refreshing…') : t(locale, '刷新列表', 'Refresh list')}
          </button>
        </div>
        <ErrorNotice message={listError} />
        <ErrorNotice message={runError} />
        <OkNotice message={runOk} />

        {listLoading && items.length === 0 ? (
          <LoadingLine>{t(locale, '定时任务列表加载中…', 'Loading automations…')}</LoadingLine>
        ) : items.length === 0 ? (
          <p className="studio-p1-empty">{t(locale, '暂无定时任务。', 'No automations yet.')}</p>
        ) : (
          <ul className="studio-p1-list studio-p1-list--scroll" aria-label={t(locale, '定时任务列表', 'Automation list')}>
            {items.map(item => {
              const dryBusy = runBusy === `${item.id}:dry`
              const formalBusy = runBusy === `${item.id}:formal`
              const isOpen = openRunsFor === item.id
              return (
                <li key={item.id} className={`studio-p1-card${isOpen ? ' is-selected' : ''}`}>
                  <div className="studio-p1-card-head">
                    <span>
                      <strong>{item.name}</strong>{' '}
                      <span className="studio-p1-mono studio-p1-meta">
                        {item.id} · v{item.version}
                      </span>{' '}
                      <StateBadge state={item.enabled ? 'enabled' : 'disabled'} />
                    </span>
                    <span className="studio-p1-actions">
                      <button
                        type="button"
                        className="studio-p1-btn"
                        onClick={() => void triggerRun(item, true)}
                        disabled={runBusy !== ''}
                      >
                        {dryBusy ? t(locale, '试跑中…', 'Previewing…') : t(locale, '试跑 dryRun:true', 'Preview (dryRun)')}
                      </button>
                      <button
                        type="button"
                        className="studio-p1-btn studio-p1-btn--primary"
                        onClick={() => void triggerRun(item, false)}
                        disabled={runBusy !== ''}
                      >
                        {formalBusy ? t(locale, '运行中…', 'Running…') : t(locale, '正式运行 dryRun:false', 'Run (dryRun:false)')}
                      </button>
                      <button
                        type="button"
                        className="studio-p1-btn studio-p1-btn--ghost"
                        onClick={() => void loadRuns(item.id)}
                        disabled={runsLoading && isOpen}
                      >
                        {t(locale, '运行记录', 'Runs')}
                      </button>
                    </span>
                  </div>
                  <div className="studio-p1-kv">
                    <span className="studio-p1-mono">
                      {item.schedule === 'custom'
                        ? `custom ${item.rrule ?? ''}`
                        : `${item.schedule} ${item.at}${item.schedule === 'weekly' && item.weekday !== null ? ` · weekday ${item.weekday}` : ''}`}{' '}
                      · {item.timeZone}
                    </span>
                    <span>owner {formatTargetKey(item.owner)}</span>
                    <span>next {formatStamp(item.nextRunAt)}</span>
                    <span>last {formatStamp(item.lastRunAt)}</span>
                    <span>timeout {item.timeout}s</span>
                    <span>reuse {String(item.reuse)}</span>
                  </div>
                  <div className="studio-p1-kv">
                    {item.projectIds.length > 0 ? <span>projects {item.projectIds.join(', ')}</span> : <span>{t(locale, '无项目', 'no projects')}</span>}
                    {item.precheck?.command ? <span className="studio-p1-mono">precheck: {compactPreview(item.precheck.command, 80)}</span> : null}
                  </div>
                  <p className="studio-p1-meta">{compactPreview(item.instruction, 200)}</p>
                </li>
              )
            })}
          </ul>
        )}
      </Section>

      {openRunsFor ? (
        <Section
          title={t(locale, `运行记录 · ${openItem?.name ?? openRunsFor}`, `Runs · ${openItem?.name ?? openRunsFor}`)}
          subtitle={
            t(locale, 'GET /studio/automations/:id/runs', 'GET /studio/automations/:id/runs') +
            ` · ${openRunsFor}`
          }
          actions={
            <>
              <button
                type="button"
                className="studio-p1-btn"
                onClick={() => void loadRuns(openRunsFor)}
                disabled={runsLoading}
              >
                {runsLoading ? t(locale, '刷新中…', 'Refreshing…') : t(locale, '刷新记录', 'Refresh runs')}
              </button>
              <button
                type="button"
                className="studio-p1-btn studio-p1-btn--ghost"
                onClick={() => setOpenRunsFor('')}
              >
                {t(locale, '收起', 'Close')}
              </button>
            </>
          }
        >
          <ErrorNotice message={runsError} />
          {runsLoading ? (
            <LoadingLine>{t(locale, '运行记录加载中…', 'Loading runs…')}</LoadingLine>
          ) : runs.length === 0 ? (
            <p className="studio-p1-empty">{t(locale, '该定时任务暂无运行记录。', 'No runs for this automation yet.')}</p>
          ) : (
            <ul className="studio-p1-list studio-p1-list--scroll" aria-label={t(locale, '定时任务运行记录', 'Automation runs')}>
              {runs.map(run => (
                <li key={run.runId} className="studio-p1-card">
                  <div className="studio-p1-card-head">
                    <span className="studio-p1-mono">{run.runId}</span>
                    <StateBadge state={run.state} />
                  </div>
                  <div className="studio-p1-kv">
                    {run.trigger ? <span>trigger {run.trigger}</span> : null}
                    {run.definitionVersion !== undefined ? <span>def v{run.definitionVersion}</span> : null}
                    {run.scheduledAt ? <span>scheduled {formatStamp(run.scheduledAt)}</span> : null}
                    {run.startedAt ? <span>started {formatStamp(run.startedAt)}</span> : null}
                    {run.endedAt ? <span>ended {formatStamp(run.endedAt)}</span> : null}
                    <span>reused {String(Boolean(run.reused))}</span>
                    {run.conversationId ? <span>conversation {run.conversationId}</span> : null}
                    {run.turnId ? <span>turn {run.turnId}</span> : null}
                  </div>
                  {run.precheckResult ? (
                    <div className="studio-p1-kv">
                      <span>
                        precheck: exit {run.precheckResult.exitCode ?? '—'} · timedOut{' '}
                        {String(Boolean(run.precheckResult.timedOut))} · {run.precheckResult.durationMs ?? '—'} ms
                      </span>
                    </div>
                  ) : null}
                  {run.error ? <ErrorNotice message={`${t(locale, '运行错误：', 'Run error: ')}${run.error}`} /> : null}
                </li>
              ))}
            </ul>
          )}
        </Section>
      ) : null}
    </div>
  )
}
