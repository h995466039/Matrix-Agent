import { useEffect, useState } from 'react'
import { FileBox, LoaderCircle } from 'lucide-react'
import { apiErrorMessage, getArtifact, type ArtifactDetail } from '../../api'
import { useLocale } from '../../LocaleContext'
import type { ArtifactItem } from '../../types'
import { getArtifactKindLabel } from '../../utils'
import { ArtifactPreview } from '../ArtifactPreview'

function Preview({ id }: { id: string }) {
  const { locale, t } = useLocale()
  const [artifact, setArtifact] = useState<ArtifactDetail | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let current = true
    setError('')
    void getArtifact(id).then(value => {
      if (current) setArtifact(value)
    }).catch(cause => {
      if (current) setError(apiErrorMessage(cause, locale))
    })
    return () => { current = false }
  }, [id, locale, attempt])
  if (error) return <div role="alert" className="inline-alert is-danger">{error}<button className="ins-link" onClick={() => setAttempt(attempt + 1)}>{t('重试', 'Retry')}</button></div>
  if (!artifact) return <p role="status" className="ins-meta"><LoaderCircle size={14} className="spin" />{t('载入产物…', 'Loading artifact…')}</p>
  return <ArtifactPreview compact artifact={artifact} />
}

export function RunArtifacts({ items }: { items: ArtifactItem[] }) {
  const { locale, t } = useLocale()
  const [selected, setSelected] = useState('')
  const id = items.find(item => item.id === selected)?.id ?? items[0]?.id
  return <div className="wr-drawer__body" tabIndex={0}>
    <section className="ins-section ins-artifacts">
      <h3><FileBox size={16} />{t('本轮产物', 'Turn artifacts')}</h3>
      {id ? <>
        <select className="input" aria-label={t('选择产物', 'Choose artifact')} value={id} onChange={event => setSelected(event.target.value)}>
          {items.map(item => <option key={item.id} value={item.id}>{getArtifactKindLabel(item.kind, locale)} · {item.name}</option>)}
        </select>
        <Preview id={id} key={id} />
      </> : <p className="ins-subtle">{t('本轮还没有产物。可切换执行回合查看其他记录。', 'No artifacts for this turn. Switch turns to see earlier results.')}</p>}
    </section>
  </div>
}
