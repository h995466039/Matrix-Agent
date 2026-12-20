import { useState } from 'react'
import { Code2, Files, FlaskConical, MessageCircleQuestion, Network, ScanSearch, type LucideIcon } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import type { MissionIntent } from '../../types'

interface Choice {
  value: MissionIntent
  icon: LucideIcon
  title: string
  hint: string
  example: string
}

export function useTaskChoices(): Choice[] {
  const { t } = useLocale()
  return [
    { value: 'ask', icon: MessageCircleQuestion, title: t('问答', 'Ask'), hint: t('直接回答，不读取仓库代码。', 'Answer without inspecting repository code.'), example: t('这些仓库分别负责哪些模块？', 'Which modules does each repository own?') },
    { value: 'research', icon: ScanSearch, title: t('调研', 'Research'), hint: t('只读分析代码，不修改文件。', 'Investigate the code without editing files.'), example: t('梳理从页面提交到后端写入的数据链路', 'Trace a form submission from the UI to storage') },
    { value: 'build', icon: Code2, title: t('开发', 'Build'), hint: t('分析需求、制定计划，再执行和验证改动。', 'Analyze, plan, implement and verify changes.'), example: t('为列表增加分页，同步更新接口和测试', 'Add pagination to the list, its API and tests') },
    { value: 'test', icon: FlaskConical, title: t('测试', 'Test'), hint: t('分析复现步骤与验证方法。', 'Analyze reproduction steps and verification options.'), example: t('检查登录过期场景，列出缺少的测试用例', 'Identify missing tests for session expiry') },
    { value: 'review', icon: Files, title: t('审查', 'Review'), hint: t('检查代码变更和跨仓库风险。', 'Check changes and cross-repository risks.'), example: t('检查最近的接口改动是否向后兼容', 'Review recent API changes for backward compatibility') },
    { value: 'coordinate', icon: Network, title: t('协调', 'Coordinate'), hint: t('梳理项目分工、依赖与协作问题。', 'Review project roles, dependencies and open issues.'), example: t('确认各项目的上线依赖与联调顺序', 'Map release dependencies and integration order') },
  ]
}

export function CommandChips({ choices, intent, onSelect }: { choices: Choice[]; intent: MissionIntent; onSelect: (value: MissionIntent) => void }) {
  const { t } = useLocale()
  const secondary = choices.filter(choice => ['test', 'review', 'coordinate'].includes(choice.value))
  const primary = choices.filter(choice => !['test', 'review', 'coordinate'].includes(choice.value))
  const [more, setMore] = useState(() => secondary.some(choice => choice.value === intent))
  const chip = ({ value, icon: Icon, title, hint }: Choice) => <button key={value} type="button" title={hint}
    aria-pressed={intent === value} onClick={() => onSelect(value)}><Icon size={16} />{title}</button>
  return <div className="task-choices" role="group" aria-label={t('任务类型', 'Task type')}>
    {primary.map(chip)}
    {more && secondary.map(chip)}
    <button type="button" className="task-more-types" aria-expanded={more} onClick={() => setMore(value => !value)}>
      {more ? t('收起类型', 'Fewer types') : t('更多类型', 'More types')}
    </button>
  </div>
}
