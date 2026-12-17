import { useState } from 'react'
import { ChevronDown, Download, Fingerprint, GitCommitHorizontal } from 'lucide-react'
import { downloadArtifact } from '../../api'
import { saveBlob } from '../../desktop'
import { useLocale } from '../../LocaleContext'
import type { DeliveryEvidence, DeliveryStepEvidence } from '../../types'
import { getArtifactKindLabel } from '../../utils'

function BoundArtifact({ artifact }: { artifact: DeliveryStepEvidence['artifacts'][number] }) {
  const { locale, t: translate } = useLocale()
  const [state, setState] = useState<'idle' | 'busy' | 'failed' | 'mismatch'>('idle')
  const download = async () => {
    setState('busy')
    try {
      const contents = await downloadArtifact(artifact.id)
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await contents.arrayBuffer()))
      const checksum = Array.from(digest, value => value.toString(16).padStart(2, '0')).join('')
      if (checksum !== artifact.checksum) {
        setState('mismatch')
        return
      }
      setState(saveBlob(artifact.name, contents) ? 'idle' : 'failed')
    } catch {
      setState('failed')
    }
  }
  return <li>
    <button type="button" disabled={state === 'busy'} onClick={() => void download()}>
      <Download size={14} />{getArtifactKindLabel(artifact.kind, locale)} · {artifact.name}
    </button>
    <code>SHA-256 · {artifact.checksum}</code>
    {state === 'failed' && <span role="alert">{translate('无法校验或保存，请重试。', 'Could not verify or save the file. Retry.')}</span>}
    {state === 'mismatch' && <span role="alert">{translate('校验和不符，已停止保存。', 'Checksum mismatch. File not saved.')}</span>}
  </li>
}

export function StepFacts({ step }: { step: DeliveryStepEvidence }) {
  const { t: translate } = useLocale()
  return <>
    <p>{step.packageId && `${step.packageId} → `}{step.id} · {step.acceptedBy || translate('未记录验收人', 'Reviewer unknown')} · {step.acceptanceNote}</p>
    {step.acceptanceState !== 'waived' && <>
      <code>{step.runId || '—'} · {translate('尝试', 'Attempt')} {step.attempt ?? '—'} · {step.commit || '—'}</code>
      <p>{step.diff ? translate(`${step.diff.files} 个文件`, `${step.diff.files} files`) + ` +${step.diff.additions} −${step.diff.deletions}` : translate('无差异记录', 'Diff unavailable')}
        {' · '}{step.tests && (step.tests.passed || step.tests.failed || step.tests.skipped) ? translate(
          `测试通过 ${step.tests.passed} / 失败 ${step.tests.failed} / 跳过 ${step.tests.skipped}`,
          `Tests: ${step.tests.passed} passed / ${step.tests.failed} failed / ${step.tests.skipped} skipped`,
        ) : translate('未采集到测试结果', 'No recorded tests')}</p>
      {step.artifacts.length ? <ul>{step.artifacts.map(artifact => <BoundArtifact key={artifact.id} artifact={artifact} />)}</ul>
        : <p>{translate('本次尝试无可核实的产物。', 'No artifacts attributable to this attempt.')}</p>}
    </>}
  </>
}

export function EvidenceTrail({ evidence, signed }: { evidence: DeliveryEvidence; signed: boolean }) {
  const { t: translate } = useLocale()
  const joint = evidence.joint
  return <details className="evidence-trail">
    <summary><Fingerprint size={17} />{signed ? translate('签收时的证据', 'Signed evidence') : translate('交付证据', 'Delivery evidence')}
      <code>v{evidence.planVersion} / {evidence.revision.slice(0, 10)}</code><ChevronDown size={14} /></summary>
    <div className="evidence-path">
      {evidence.assignment && <code>{translate('分工', 'Assignment')} · {evidence.assignment.proposalId} v{evidence.assignment.proposalRevision} · {evidence.assignment.confirmationId}</code>}
      <code>{evidence.planId} · {evidence.revision}</code>
      {evidence.steps.map(step => <details key={step.id} className="evidence-step">
        <summary><GitCommitHorizontal size={16} /><strong>{step.projectCode}</strong><span>{step.title}</span>
          <code>{step.acceptanceState === 'waived' ? translate('已豁免', 'Waived') : step.commit?.slice(0, 9) || translate('未记录提交', 'No commit')}</code></summary>
        <StepFacts step={step} />
      </details>)}
      {evidence.contracts.map(contract => <code key={contract.id}>{contract.id} · v{contract.version} · {contract.contractChecksum || '—'}</code>)}
      {evidence.verifications.map(check => <span key={check.id}>{check.subject} · {check.id}</span>)}
      {joint.reportId && <code>{translate('联调报告', 'Joint report')} · {joint.reportId} · {joint.reportRevision}</code>}
    </div>
  </details>
}
