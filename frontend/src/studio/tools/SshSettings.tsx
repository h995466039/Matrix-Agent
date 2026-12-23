import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Folder,
  KeyRound,
  LoaderCircle,
  Plus,
  Plug,
  RefreshCw,
  Server,
  ShieldCheck,
  X,
} from 'lucide-react'
import {
  P2ApiError,
  p2Api,
  type SshHost,
  type SshHostInput,
  type SshTestResult,
} from '../../features/studio/p2/p2Api'
import {
  Loading,
  Notice,
  Pill,
  toolError,
  toolErrorBrief,
  useFeatureFlag,
  useToolToast,
} from './shared'

interface HostForm {
  name: string
  address: string
  port: string
  user: string
  auth: SshHostInput['auth']
  credentialRef: string
  dir: string
}

interface HostTestState {
  ok: boolean
  result?: SshTestResult
  error?: string
}

const EMPTY_FORM: HostForm = {
  name: '',
  address: '',
  port: '22',
  user: '',
  auth: 'agent',
  credentialRef: '',
  dir: '',
}

function hostKey(host: SshHost): string {
  return host.hostId ?? host.id
}

function authLabel(auth: string): string {
  if (auth === 'agent') return 'SSH Agent'
  if (auth === 'key') return '私钥'
  if (auth === 'password') return '密码'
  return auth || '未知认证'
}

export default function SshSettings() {
  const enabled = useFeatureFlag('ssh')
  const toast = useToolToast()

  const [hosts, setHosts] = useState<SshHost[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [form, setForm] = useState<HostForm>(EMPTY_FORM)
  const [formError, setFormError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [tests, setTests] = useState<Record<string, HostTestState>>({})
  const requestSeq = useRef(0)

  const loadHosts = useCallback(
    async (announce = true): Promise<void> => {
      const seq = ++requestSeq.current
      setLoading(true)
      try {
        const res = await p2Api.listSshHosts()
        if (seq !== requestSeq.current) return
        setHosts(Array.isArray(res.items) ? res.items : [])
        setLoaded(true)
        setError(null)
      } catch (err) {
        if (seq !== requestSeq.current) return
        setError(toolError(err))
        if (announce) toast.error('无法读取 SSH 主机', err)
      } finally {
        if (seq === requestSeq.current) setLoading(false)
      }
    },
    [toast],
  )

  useEffect(() => {
    if (!enabled) return
    void loadHosts()
    return () => {
      requestSeq.current += 1
    }
  }, [enabled, loadHosts])

  const patchForm = (patch: Partial<HostForm>) => {
    setForm((prev) => ({ ...prev, ...patch }))
  }

  const submitHost = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (creating) return
    const name = form.name.trim()
    const address = form.address.trim()
    const user = form.user.trim()
    const portNumber = Number(form.port)
    if (!name || !address || !user) {
      setFormError('请填写名称、地址和用户。')
      toast.warn('主机信息不完整', '名称、地址和用户为必填项。')
      return
    }
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      setFormError('端口必须是 1–65535 之间的整数。')
      toast.warn('端口无效', '端口范围 1–65535。')
      return
    }
    const credentialRef = form.credentialRef.trim()
    const dir = form.dir.trim()
    const body: SshHostInput & { credentialRef?: string; dir?: string } = {
      name,
      address,
      port: portNumber,
      user,
      auth: form.auth,
      ...(credentialRef ? { credentialRef } : {}),
      ...(dir ? { dir } : {}),
    }
    setCreating(true)
    setFormError(null)
    try {
      const created = await p2Api.createSshHost(body)
      setHosts((prev) => [created, ...prev.filter((host) => hostKey(host) !== hostKey(created))])
      setLoaded(true)
      setError(null)
      setForm(EMPTY_FORM)
      setFormOpen(false)
      toast.success('已添加 SSH 主机', `${created.name} · ${created.user}@${created.address}:${created.port}`)
    } catch (err) {
      setFormError(toolError(err))
      if (err instanceof P2ApiError && err.status === 409) {
        toast.warn('主机已存在或冲突', toolErrorBrief(err))
      } else {
        toast.error('添加 SSH 主机失败', err)
      }
    } finally {
      setCreating(false)
    }
  }

  const testHost = async (host: SshHost) => {
    if (testingId) return
    const key = hostKey(host)
    setTestingId(key)
    setTests((prev) => {
      const next = { ...prev }
      delete next[key]
      return next
    })
    try {
      const result = await p2Api.testSshHost(key, host.version)
      setTests((prev) => ({ ...prev, [key]: { ok: result.state === 'ok', result } }))
      if (result.fingerprint) {
        setHosts((prev) =>
          prev.map((item) => (hostKey(item) === key ? { ...item, fingerprint: result.fingerprint } : item)),
        )
      }
      if (result.state === 'ok') {
        toast.success(
          'SSH 主机测试通过',
          `${host.name}${result.latencyMs !== undefined ? ` · ${result.latencyMs} ms` : ''}`,
        )
      } else {
        toast.warn('SSH 主机测试未通过', result.reason ?? result.state)
      }
      void loadHosts(false)
    } catch (err) {
      setTests((prev) => ({ ...prev, [key]: { ok: false, error: toolError(err) } }))
      if (err instanceof P2ApiError && err.status === 409) {
        toast.warn('主机版本已变化，已重新读取', toolErrorBrief(err))
        void loadHosts(false)
      } else {
        toast.error('测试 SSH 主机失败', err)
      }
    } finally {
      setTestingId(null)
    }
  }

  const submitDisabled = creating || !enabled

  return (
    <section className="mt-settings" aria-labelledby="mt-ssh-title">
      <div className="mt-settings__head">
        <div className="mt-settings__heading">
          <h3 id="mt-ssh-title">
            <Server size={15} aria-hidden="true" /> SSH 主机
          </h3>
          <small>管理全局 SSH 主机；测试连通性并固定主机指纹。</small>
        </div>
        <div className="mt-row">
          <button
            type="button"
            className="mt-btn"
            onClick={() => void loadHosts(true)}
            disabled={loading || !enabled}
          >
            <RefreshCw size={14} className={loading ? 'mt-spin' : undefined} aria-hidden="true" /> 刷新
          </button>
          <button
            type="button"
            className="mt-btn mt-primary"
            onClick={() => {
              setFormOpen((open) => !open)
              setFormError(null)
            }}
            aria-expanded={formOpen}
            disabled={!enabled}
          >
            <Plus size={14} aria-hidden="true" /> {formOpen ? '收起表单' : '添加主机'}
          </button>
        </div>
      </div>

      {!enabled ? (
        <Notice tone="warn">当前服务未启用 SSH 主机管理。</Notice>
      ) : formOpen ? (
        <form className="mt-host-form" onSubmit={(event) => void submitHost(event)} noValidate>
          <div className="mt-card__head">
            <h4 className="mt-title">
              <Plus size={14} aria-hidden="true" /> 添加 SSH 主机
            </h4>
            <span className="mt-grow" />
            <button
              type="button"
              className="mt-icon-btn"
              onClick={() => {
                setFormOpen(false)
                setFormError(null)
              }}
              aria-label="关闭表单"
              title="关闭表单"
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
          <div className="mt-form">
            <label className="mt-field">
              <small>名称 *</small>
              <input
                className="mt-input"
                value={form.name}
                onChange={(event) => patchForm({ name: event.target.value })}
                placeholder="例如 prod"
                maxLength={100}
                aria-label="主机名称"
                disabled={creating}
                autoComplete="off"
              />
            </label>
            <label className="mt-field">
              <small>地址 *</small>
              <input
                className="mt-input"
                value={form.address}
                onChange={(event) => patchForm({ address: event.target.value })}
                placeholder="例如 10.0.0.10 或 host.example.com"
                maxLength={255}
                aria-label="主机地址"
                disabled={creating}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="mt-field">
              <small>端口</small>
              <input
                className="mt-input"
                value={form.port}
                onChange={(event) => patchForm({ port: event.target.value })}
                placeholder="22"
                inputMode="numeric"
                aria-label="端口"
                disabled={creating}
                autoComplete="off"
              />
            </label>
            <label className="mt-field">
              <small>用户 *</small>
              <input
                className="mt-input"
                value={form.user}
                onChange={(event) => patchForm({ user: event.target.value })}
                placeholder="例如 deploy"
                maxLength={128}
                aria-label="登录用户"
                disabled={creating}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="mt-field">
              <small>认证方式</small>
              <select
                className="mt-select"
                value={form.auth}
                onChange={(event) => patchForm({ auth: event.target.value as SshHostInput['auth'] })}
                aria-label="认证方式"
                disabled={creating}
              >
                <option value="agent">SSH Agent</option>
                <option value="key">私钥</option>
                <option value="password">密码</option>
              </select>
            </label>
            <label className="mt-field">
              <small>凭据引用（可选）</small>
              <input
                className="mt-input"
                value={form.credentialRef}
                onChange={(event) => patchForm({ credentialRef: event.target.value })}
                placeholder="系统凭据引用，仅保存在后端"
                maxLength={256}
                aria-label="凭据引用"
                disabled={creating}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="mt-field mt-field--wide">
              <small>默认目录（可选）</small>
              <input
                className="mt-input"
                value={form.dir}
                onChange={(event) => patchForm({ dir: event.target.value })}
                placeholder="例如 /srv/app"
                maxLength={500}
                aria-label="默认目录"
                disabled={creating}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          </div>
          {formError ? <Notice tone="error">{formError}</Notice> : null}
          <div className="mt-form__actions">
            <button
              type="button"
              className="mt-btn"
              onClick={() => {
                setForm(EMPTY_FORM)
                setFormError(null)
              }}
              disabled={creating}
            >
              重置
            </button>
            <button type="submit" className="mt-btn mt-primary" disabled={submitDisabled}>
              {creating ? (
                <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
              ) : (
                <Plus size={14} aria-hidden="true" />
              )}
              保存主机
            </button>
          </div>
        </form>
      ) : null}

      {error && !loaded ? (
        <Notice
          tone="error"
          action={
            <button type="button" className="mt-btn" onClick={() => void loadHosts(true)} disabled={loading}>
              重试
            </button>
          }
        >
          {error}
        </Notice>
      ) : !loaded && loading ? (
        <Loading label="正在加载 SSH 主机…" />
      ) : hosts.length === 0 ? (
        <div className="mt-empty mt-empty--card">
          <span className="mt-empty__icon">
            <Server size={20} aria-hidden="true" />
          </span>
          <strong>还没有 SSH 主机</strong>
          <span>点击「添加主机」录入主机信息，添加后可测试连接并记录指纹。</span>
        </div>
      ) : (
        <div className="mt-hosts">
          {error ? <Notice tone="error">{error}</Notice> : null}
          {hosts.map((host) => {
            const key = hostKey(host)
            const test = tests[key]
            const testing = testingId === key
            return (
              <article key={key} className="mt-host">
                <div className="mt-host__head">
                  <span className="mt-host__badge">
                    <Server size={15} aria-hidden="true" />
                  </span>
                  <div className="mt-host__id">
                    <strong>{host.name}</strong>
                    <code className="mt-host__addr">
                      {host.user}@{host.address}:{host.port}
                    </code>
                  </div>
                  <span className="mt-grow" />
                  <Pill tone="neutral">{authLabel(host.auth)}</Pill>
                  <Pill tone="blue">v{host.version}</Pill>
                  <button
                    type="button"
                    className="mt-btn"
                    onClick={() => void testHost(host)}
                    disabled={testingId !== null || creating}
                  >
                    {testing ? (
                      <LoaderCircle size={14} className="mt-spin" aria-hidden="true" />
                    ) : (
                      <Plug size={14} aria-hidden="true" />
                    )}
                    测试连接
                  </button>
                </div>
                <div className="mt-host__facts">
                  <span className="mt-fact">
                    <ShieldCheck size={13} aria-hidden="true" />
                    {host.fingerprint ? (
                      <span>
                        指纹 <code>{host.fingerprint}</code>
                      </span>
                    ) : (
                      <span className="mt-muted">尚未确认指纹</span>
                    )}
                  </span>
                  <span className="mt-fact">
                    <KeyRound size={13} aria-hidden="true" />
                    {host.credentialConfigured ? (
                      <span>凭据已配置</span>
                    ) : host.credentialRef ? (
                      <span>
                        凭据引用 <code>{host.credentialRef}</code>
                      </span>
                    ) : (
                      <span className="mt-muted">未配置凭据引用</span>
                    )}
                  </span>
                  {host.dir ? (
                    <span className="mt-fact">
                      <Folder size={13} aria-hidden="true" />
                      <span>
                        目录 <code>{host.dir}</code>
                      </span>
                    </span>
                  ) : null}
                  <span className="mt-fact mt-muted">ID {key}</span>
                </div>
                {test ? (
                  test.result ? (
                    <Notice tone={test.ok ? 'ok' : 'warn'}>
                      测试结果：{test.result.state}
                      {test.result.latencyMs !== undefined ? ` · ${test.result.latencyMs} ms` : ''}
                      {test.result.fingerprint ? (
                        <>
                          {' '}
                          · 指纹 <code>{test.result.fingerprint}</code>
                        </>
                      ) : null}
                      {test.result.reason ? ` · ${test.result.reason}` : ''}
                    </Notice>
                  ) : (
                    <Notice tone="error">测试失败：{test.error}</Notice>
                  )
                ) : null}
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}
