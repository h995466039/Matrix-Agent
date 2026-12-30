import { useEffect, useState } from 'react'
import { Check, Copy, Loader2, Plus, Trash2 } from 'lucide-react'
import { newStudioClientId, studioErrorSummary } from '../../apiCore'
import { useProjects } from '../../store'
import {
  getProfileDecisions,
  getSystemOneSettings,
  probeSystemOne,
  saveSystemOne,
  systemOneReasons as errors,
  type Binding,
  type Mode,
  type ProbeResult,
  type SystemOneConfig,
  type SystemOneDecision,
  type SystemOneProfile,
  type SystemOneSettings as Snapshot,
} from '../../system-one'
import { ErrorLine, LoadingLine, NoticeLine, PrefRow, PrefSection, PrefSwitch, formatDateTime } from '../ui'
import { useSettingsDirtySource } from './settingsGuard'
import './system-one.css'

type Source = 'managed' | SystemOneProfile['preset']
const presets: Record<Source, Omit<SystemOneProfile, 'id' | 'driver'>> = {
  managed: {
    name: 'Laya Multilingual',
    preset: 'laya',
    managed: true,
    baseUrl: '',
    model: 'multilingual',
    credentialSlot: null,
    timeoutMs: 5000,
  },
  laya: {
    name: '自建 Laya',
    preset: 'laya',
    managed: false,
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'multilingual',
    credentialSlot: null,
    timeoutMs: 3000,
  },
  jev: {
    name: 'TypeSafe Jev',
    preset: 'jev',
    managed: false,
    baseUrl: 'https://api.typesafe.ai/v1',
    model: 'jev-1.16.0',
    credentialSlot: 'TEAM_JEV',
    timeoutMs: 1200,
  },
  compatible: {
    name: '兼容服务',
    preset: 'compatible',
    managed: false,
    baseUrl: '',
    model: '',
    credentialSlot: null,
    timeoutMs: 2000,
  },
}

function configOf({ enabled, profiles, defaultBinding, overrides }: Snapshot): SystemOneConfig {
  return { enabled, profiles, defaultBinding, overrides }
}

function isRemote(profile: SystemOneProfile) {
  if (profile.managed || !profile.baseUrl) return false
  try {
    return !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(profile.baseUrl).hostname)
  } catch {
    return false
  }
}

function BindingControl({
  name,
  profiles,
  binding,
  onChange,
}: {
  name: string
  profiles: SystemOneProfile[]
  binding: Binding
  onChange: (value: Binding) => void
}) {
  return (
    <div className="so-controls">
      {binding.mode !== 'off' && (
        <select
          aria-label={name + '决策模型'}
          value={binding.profileId}
          onChange={(e) => onChange({ mode: binding.mode, profileId: e.target.value })}
        >
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {isRemote(p) ? '远端' : '本机'}
            </option>
          ))}
        </select>
      )}
      <select
        aria-label={name + '工作模式'}
        value={binding.mode}
        onChange={(e) => {
          const mode = e.target.value as Mode
          if (mode === 'off') onChange({ mode })
          else onChange({ mode, profileId: binding.mode === 'off' ? profiles[0].id : binding.profileId })
        }}
      >
        <option value="assist" disabled={!profiles.length}>
          辅助决策
        </option>
        <option value="observe" disabled={!profiles.length}>
          仅观察
        </option>
        <option value="off">关闭</option>
      </select>
    </div>
  )
}

function Diagnostics({ profileId }: { profileId: string }) {
  const { codeOf } = useProjects()
  const projectLabel = (id: string) => codeOf(id) || id
  const [records, setRecords] = useState<SystemOneDecision[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    getProfileDecisions(profileId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setRecords(data.items)
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(studioErrorSummary(err))
      })
    return () => controller.abort()
  }, [profileId])
  return (
    <details className="so-history">
      <summary>最近的分配记录（{records.length}）</summary>
      <ErrorLine message={error} />
      {records.map((row) => (
        <PrefRow
          key={row.id}
          label={`${row.resolvedModel || row.requestedModel || row.preset} · ${formatDateTime(row.createdAt)}`}
          description={
            row.reason ? errors[row.reason] || row.reason : row.mode === 'observe' ? '仅观察' : '辅助决策'
          }
        >
          <span>
            建议 {row.advice?.projects.map((p) => projectLabel(p.projectId)).join('、') || '—'}
            <br />
            协调员选择 {row.selectedIds.map(projectLabel).join('、') || '—'}
          </span>
        </PrefRow>
      ))}
    </details>
  )
}

export function SystemOneSettings() {
  const [saved, setSaved] = useState<Snapshot>()
  const [draft, setDraft] = useState<SystemOneConfig>()
  const [selectedId, setSelectedId] = useState('')
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)
  const [busy, setBusy] = useState<'save' | 'probe' | null>(null)
  const [reload, setReload] = useState(0)
  const [tested, setTested] = useState<{ fingerprint: string; result: ProbeResult }>()
  const dirty = Boolean(saved && draft && JSON.stringify(draft) !== JSON.stringify(configOf(saved)))
  useSettingsDirtySource('system-one', 'System One', dirty)

  useEffect(() => {
    const controller = new AbortController()
    getSystemOneSettings(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        setSaved(data)
        setDraft(configOf(data))
        setSelectedId(
          data.defaultBinding.mode !== 'off' ? data.defaultBinding.profileId : (data.profiles[0]?.id ?? ''),
        )
        setError('')
        setTested(undefined)
        setSuccess(false)
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(studioErrorSummary(err))
      })
    return () => controller.abort()
  }, [reload])

  const preparing = saved?.runtime.status === 'installing' || saved?.runtime.status === 'starting'
  useEffect(() => {
    if (!preparing && busy !== 'probe') return
    const controller = new AbortController()
    const timer = window.setInterval(() => {
      getSystemOneSettings(controller.signal)
        .then(({ runtime }) => {
          if (!controller.signal.aborted) setSaved((prev) => prev && { ...prev, runtime })
        })
        .catch(() => {})
    }, 1800)
    return () => {
      window.clearInterval(timer)
      controller.abort()
    }
  }, [busy, preparing])

  if (!saved || !draft)
    return error ? (
      <>
        <ErrorLine message={error} />
        <button className="btn" onClick={() => setReload((n) => n + 1)}>
          重新加载
        </button>
      </>
    ) : (
      <LoadingLine />
    )
  const { profiles, defaultBinding, overrides } = draft
  const profile = profiles.find((p) => p.id === selectedId)
  const source = profile?.managed ? 'managed' : profile?.preset
  const token = JSON.stringify(profile)
  const persisted = saved.profiles.find((p) => p.id === selectedId)
  const diagnostic = saved.diagnostics[selectedId]
  const unchanged = JSON.stringify(persisted) === token
  const credentialIssue =
    unchanged &&
    diagnostic &&
    (diagnostic.credentialState === 'missing' || diagnostic.credentialState === 'url_mismatch')
  const lastTest = tested?.fingerprint === token ? tested.result : unchanged ? diagnostic?.lastProbe : null
  const availableSpaces = saved.spaces.filter((s) => !overrides.some((o) => o.scopeKey === s.scopeKey))
  const update = (changes: Partial<SystemOneConfig>) => {
    setDraft({ ...draft, ...changes })
    setError('')
    setSuccess(false)
  }
  const edit = (changes: Partial<SystemOneProfile>) =>
    update({ profiles: profiles.map((p) => (p.id === selectedId ? { ...p, ...changes } : p)) })
  const add = (original?: SystemOneProfile) => {
    const id = newStudioClientId('so')
    const next: SystemOneProfile = original
      ? { ...original, id, name: original.name + ' 副本', credentialSlot: null }
      : { ...presets.laya, driver: 'systemone-http-v1', id }
    update({ profiles: [...profiles, next] })
    setSelectedId(id)
  }
  const isDefault = defaultBinding.mode !== 'off' && defaultBinding.profileId === selectedId
  const used = isDefault || overrides.some((b) => b.mode !== 'off' && b.profileId === selectedId)
  const remove = () => {
    const remaining = profiles.filter((p) => p.id !== selectedId)
    update({ profiles: remaining })
    setSelectedId(remaining[0]?.id ?? '')
  }
  const runProbe = async () => {
    if (!profile || busy) return
    setBusy('probe')
    setError('')
    setSuccess(false)
    try {
      const result = await probeSystemOne(profile, saved.version)
      setTested({ fingerprint: token, result })
      if (profile.managed) {
        const { runtime } = await getSystemOneSettings()
        setSaved((prev) => prev && { ...prev, runtime })
      }
    } catch (err) {
      setError(studioErrorSummary(err))
    } finally {
      setBusy(null)
    }
  }
  const save = async () => {
    if (busy) return
    setBusy('save')
    setError('')
    try {
      const result = await saveSystemOne(draft, saved.version)
      setSaved(result)
      setDraft(configOf(result))
      setSuccess(true)
    } catch (err) {
      setError(studioErrorSummary(err))
    } finally {
      setBusy(null)
    }
  }
  const runtime = saved.runtime
  const runtimeLabel = {
    idle: '按需启动',
    installing: '正在准备依赖与模型',
    starting: '正在载入模型',
    ready: '已就绪',
    failed: errors[runtime.reason ?? ''] || '启动失败',
  }[runtime.status]
  return (
    <div className="so-settings">
      <div className="so-save">
        <h3>决策与分配</h3>
        <span role="status">{dirty ? '更改将在保存后生效' : success ? '设置已保存' : ''}</span>
        {dirty && (
          <button
            className="btn"
            disabled={!!busy}
            onClick={() => {
              setDraft(configOf(saved))
              setSelectedId(saved.profiles[0]?.id ?? '')
              setError('')
            }}
          >
            撤销更改
          </button>
        )}
        <button className="btn primary" disabled={!dirty || !!busy} onClick={save}>
          <Check size={14} />
          保存设置
        </button>
      </div>
      {error && (
        <div>
          <ErrorLine message={error} />
          <button className="btn" onClick={() => setReload((n) => n + 1)}>
            重新加载并放弃草稿
          </button>
        </div>
      )}
      <fieldset disabled={busy === 'save'}>
        <div className="pref-group">
          <PrefRow
            label="启用 System One"
            description="分析团队任务，向协调员建议拆分和分工，在对话右侧展示协作任务流。"
          >
            <PrefSwitch
              label="启用 System One"
              checked={draft.enabled}
              onChange={(enabled) => update({ enabled })}
            />
          </PrefRow>
          <PrefRow label="全局默认" description="仅观察时照常调用模型，结果只用于对照。">
            <BindingControl
              name="全局"
              profiles={profiles}
              binding={defaultBinding}
              onChange={(value) => update({ defaultBinding: value })}
            />
          </PrefRow>
        </div>
        <PrefSection title="模型配置">
          <PrefRow label="编辑配置">
            <div className="so-controls">
              {profile && (
                <select
                  aria-label="编辑配置"
                  value={selectedId}
                  onChange={(e) => {
                    setSelectedId(e.target.value)
                    setError('')
                  }}
                >
                  {profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              )}
              <button className="btn" onClick={() => add()}>
                <Plus size={14} />
                新增
              </button>
              {profile && (
                <button className="btn" title="复制配置" aria-label="复制配置" onClick={() => add(profile)}>
                  <Copy size={14} />
                </button>
              )}
              {profile && (
                <button
                  className="btn"
                  title={used ? '请先取消或更改绑定' : '删除配置'}
                  disabled={used}
                  aria-label="删除配置"
                  onClick={remove}
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          </PrefRow>
          {profile && (
            <>
              <div className="so-fields">
                <label>
                  连接方式
                  <select value={source} onChange={(e) => edit(presets[e.target.value as Source])}>
                    <option value="managed">内置 Laya · 本机</option>
                    <option value="laya">自建 Laya</option>
                    <option value="jev">TypeSafe Jev</option>
                    <option value="compatible">兼容服务</option>
                  </select>
                </label>
                <label>
                  配置名称
                  <input maxLength={80} value={profile.name} onChange={(e) => edit({ name: e.target.value })} />
                </label>
                {!profile.managed && (
                  <>
                    <label className="so-wide">
                      API 基址
                      {profile.preset === 'jev' ? (
                        <select value={profile.baseUrl} onChange={(e) => edit({ baseUrl: e.target.value })}>
                          <option>https://api.typesafe.ai/v1</option>
                          <option>https://api.us.typesafe.ai/v1</option>
                        </select>
                      ) : (
                        <input
                          placeholder="http://127.0.0.1:8000/v1"
                          value={profile.baseUrl}
                          onChange={(e) => edit({ baseUrl: e.target.value.trim() })}
                        />
                      )}
                    </label>
                    <label>
                      模型 ID
                      <input
                        value={profile.model ?? ''}
                        disabled={profile.model === null}
                        onChange={(e) => edit({ model: e.target.value })}
                      />
                    </label>
                    <label>
                      后端凭据名称
                      <input
                        autoComplete="off"
                        value={profile.credentialSlot ?? ''}
                        placeholder={isRemote(profile) ? 'TEAM_JEV' : '本机可留空'}
                        onChange={(e) => edit({ credentialSlot: e.target.value.toUpperCase().trim() || null })}
                      />
                    </label>
                    {profile.preset === 'laya' && (
                      <label className="so-auto">
                        <input
                          type="checkbox"
                          checked={profile.model === null}
                          onChange={(e) => edit({ model: e.target.checked ? null : 'multilingual' })}
                        />
                        服务端自动路由
                      </label>
                    )}
                  </>
                )}
                <label>
                  推理超时（毫秒）
                  <input
                    type="number"
                    min="100"
                    max="15000"
                    value={profile.timeoutMs || ''}
                    onChange={(e) => edit({ timeoutMs: Number(e.target.value) })}
                  />
                </label>
                {profile.managed && (
                  <span className="so-runtime" role="status">
                    {preparing && <Loader2 className="page-spin" size={14} aria-hidden="true" />}
                    multilingual · {runtimeLabel}
                  </span>
                )}
              </div>
              {profile.managed && (
                <NoticeLine>
                  首次使用时自动准备运行环境和多语模型，约占 1.4 GB 磁盘空间。安装期间由原协调流程处理。
                  模型启动后会额外占用本机内存，可在窗口底栏查看实际用量。
                </NoticeLine>
              )}
              {!profile.managed && profile.preset === 'laya' && !isRemote(profile) && (
                <NoticeLine>自建 Laya 在本机运行时会额外占用内存，用量计入窗口底栏的整机内存。</NoticeLine>
              )}
              {isRemote(profile) && (
                <NoticeLine tone="warn">
                  此配置会向远端发送脱敏的任务目标、项目和 Agent 能力摘要、执行报告片段及验收摘要。辅助和观察模式均可能产生费用。
                </NoticeLine>
              )}
              {profile.credentialSlot && (
                <p className="so-hint">
                  在后端设置 MATRIX_STUDIO_SYSTEM_ONE_API_KEY_{profile.credentialSlot}，并将
                  MATRIX_STUDIO_SYSTEM_ONE_URL_{profile.credentialSlot} 设为上面的 API 基址。
                </p>
              )}
              {credentialIssue && (
                <NoticeLine tone="warn">
                  {diagnostic.credentialState === 'missing' ? errors.credential_missing : errors.url_mismatch}
                </NoticeLine>
              )}
              <PrefRow
                label="连接状态"
                description={
                  lastTest
                    ? [
                        formatDateTime(lastTest.checkedAt),
                        lastTest.resolvedModel,
                        lastTest.elapsedMs + ' ms',
                        lastTest.reason && (errors[lastTest.reason] || lastTest.reason),
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    : undefined
                }
              >
                {lastTest && (
                  <span role="status">
                    {{ ready: '可用', partial: '部分可用', failed: '连接失败' }[lastTest.status]}
                  </span>
                )}
                <button className="btn" disabled={!!busy} onClick={runProbe}>
                  {busy === 'probe' && <Loader2 className="page-spin" size={14} />}
                  {busy === 'probe' ? '检查中…' : '检查连接'}
                </button>
              </PrefRow>
              {lastTest && (
                <p className="so-hint">
                  {(['choice', 'score', 'binary'] as const)
                    .map(
                      (key, i) => ['选择', '评分', '概率'][i] + (lastTest.kinds[key] === 'ok' ? ' ✓' : ' 未验证'),
                    )
                    .join('　')}
                </p>
              )}
              {!isDefault && (
                <PrefRow label="全局使用此配置">
                  <button
                    className="btn"
                    onClick={() =>
                      update({
                        defaultBinding: {
                          mode: defaultBinding.mode === 'off' ? 'assist' : defaultBinding.mode,
                          profileId: selectedId,
                        },
                      })
                    }
                  >
                    设为默认
                  </button>
                </PrefRow>
              )}
              {persisted && <Diagnostics key={selectedId} profileId={selectedId} />}
            </>
          )}
        </PrefSection>
        <PrefSection title="空间配置">
          <PrefRow label="按空间选择模型" description="未单独配置的空间继承全局默认。">
            <select
              aria-label="添加空间配置"
              disabled={!availableSpaces.length}
              value=""
              onChange={(e) =>
                update({ overrides: [...overrides, { scopeKey: e.target.value, ...defaultBinding }] })
              }
            >
              <option value="" disabled>
                {availableSpaces.length ? '添加空间…' : '无可添加空间'}
              </option>
              {availableSpaces.map((s) => (
                <option value={s.scopeKey} key={s.scopeKey}>
                  {s.name} {s.scopeKey.startsWith('legacy:') ? '· V5' : ''}
                </option>
              ))}
            </select>
          </PrefRow>
          {overrides.map((binding) => {
            const { scopeKey } = binding
            const name = saved.spaces.find((s) => s.scopeKey === scopeKey)?.name ?? '已失效空间'
            return (
              <PrefRow key={scopeKey} label={name}>
                <BindingControl
                  name={name}
                  profiles={profiles}
                  binding={binding}
                  onChange={(value) =>
                    update({
                      overrides: overrides.map((o) => (o.scopeKey === scopeKey ? { scopeKey, ...value } : o)),
                    })
                  }
                />
                <button
                  className="btn"
                  onClick={() => update({ overrides: overrides.filter((o) => o.scopeKey !== scopeKey) })}
                >
                  恢复继承
                </button>
              </PrefRow>
            )
          })}
        </PrefSection>
      </fieldset>
    </div>
  )
}
