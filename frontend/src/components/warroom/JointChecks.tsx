import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, CircleAlert, FlaskConical, LoaderCircle, Play, RefreshCw } from 'lucide-react'
import { apiErrorMessage, jointTests } from '../../api'
import { useLocale } from '../../LocaleContext'
import type { CollaborationSnapshot, JointTestStatus } from '../../types'
import { formatTimestamp } from '../../utils'
import '../../styles/operations.css'

export function JointChecks({ snapshot }: { snapshot: CollaborationSnapshot }) {
  const { t, locale } = useLocale()
  const [data, setData] = useState<JointTestStatus>()
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const id = snapshot.mission.id
  const policy = snapshot.deliveryEvidence?.joint.required
  const revision = snapshot.actions.find(a => a.kind === 'accept_delivery')?.id
  const latest = snapshot.decisions.find(d => d.subjectType === 'joint_test')?.id
  const generation = useRef(0)
  useEffect(() => {
    const current = ++generation.current
    let timer: number | undefined
    const read = async () => {
      try {
        const status = await jointTests(id)
        if (generation.current !== current) return
        setData(status)
        setError('')
        if (status.running) timer = window.setTimeout(() => void read(), 3000)
      } catch (cause) { if (generation.current === current) setError(apiErrorMessage(cause, locale)) }
    }
    void read()
    return () => { generation.current++; window.clearTimeout(timer) }
  }, [id, revision, latest, refresh, locale])
  const run = async () => {
    if (!data?.ready || data.running || busy) return
    setBusy(true)
    setError('')
    setExpanded(true)
    const current = ++generation.current
    try {
      const next = await jointTests(id, data.revision)
      if (current === generation.current) setData(next)
    } catch (cause) { setError(apiErrorMessage(cause, locale)) }
    finally { setBusy(false) }
  }
  const reasons = {
    unconfigured: t('未配置联调程序', 'No runner configured'), invalid_runner: t('联调程序不可用', 'Runner unavailable'),
    not_ready: t('本轮不可启动联调', 'Not ready'), missing_commit: t('缺少可定位的提交', 'Missing revision'),
    single_repo: t('不足两个可联合验证的仓库', 'Fewer than two eligible repositories'),
  }
  const running = busy || data?.running
  const report = data?.report
  const label = error ? t('状态待核对', 'Status unconfirmed') : running ? t('联调执行中', 'Testing') : !data ? t('读取中', 'Loading') : data.stale
    ? t('旧报告已失效', 'Previous report stale') : report ? report.state === 'passed' ? t('联调通过', 'Passed') : t('联调失败', 'Failed')
    : data.reason ? reasons[data.reason] : t('本轮尚未联调', 'Not tested yet')
  return <section className="joint-tests" aria-label={t('跨仓联调', 'Joint tests')}>
    <header><button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <FlaskConical size={16} /><strong>{t('跨仓联调', 'Joint tests')}</strong>
      {policy !== undefined && <small>{policy ? t('签收必需', 'Required') : t('可选', 'Optional')}</small>}
      <span data-state={error || data?.stale || running ? '' : report?.state}>{label}</span><ChevronDown size={14} /></button>
      {data?.ready && <button className="desk-link" disabled={running || !!error} onClick={() => void run()}>
        {running ? <LoaderCircle className="spin" size={14} /> : <Play size={14} />}{t('运行联调', 'Run joint tests')}</button>}
    </header>
    {error && <p role="alert">{error} <button className="desk-link" onClick={() => setRefresh(n => n + 1)}><RefreshCw size={14} />{t('刷新', 'Refresh')}</button></p>}
    {expanded && data && <div>
      <p>{t('本轮提交', 'Current commits')} · {data.projects.map(p => `${p.code} ${p.commit.slice(0, 9) || '—'}`).join(' / ')}</p>
      {report && <><small>{data.stale && t('历史报告 · ', 'Previous report · ')}{formatTimestamp(report.finishedAt, locale)} · {report.summary}</small>
        {data.stale && <p>{report.projects.map(p => `${p.code} ${p.commit.slice(0, 9)}`).join(' / ')}</p>}
        {report.checks.map((check, index) => <div key={index} className="joint-result" data-state={data.stale || running ? '' : check.passed ? 'passed' : 'failed'}>
          {check.passed ? <Check size={14} /> : <CircleAlert size={14} />} {check.name}{check.detail && <small>{check.detail}</small>}
        </div>)}
      </>}
    </div>}
  </section>
}
