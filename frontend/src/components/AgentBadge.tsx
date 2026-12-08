import {
  Bot,
  Braces,
  Cpu,
  GitBranch,
  Layers,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
} from 'lucide-react'
import type { AgentAccent, AgentIcon } from '../types'

const iconMap = {
  bot: Bot,
  code: Braces,
  shield: ShieldCheck,
  cpu: Cpu,
  sparkles: Sparkles,
  'git-branch': GitBranch,
  terminal: SquareTerminal,
  layers: Layers,
} satisfies Record<AgentIcon, typeof Bot>

interface AgentBadgeProps {
  name: string
  icon?: AgentIcon
  accent?: AgentAccent
  role?: string
  size?: 'sm' | 'md' | 'lg'
  showCopy?: boolean
}

export function AgentBadge({
  name,
  icon = 'bot',
  accent = 'amber',
  role,
  size = 'md',
  showCopy = true,
}: AgentBadgeProps) {
  const Icon = iconMap[icon] ?? Bot
  return (
    <span className={`agent-badge agent-badge--${size} agent-accent--${accent}`}>
      <span className="agent-badge__mark" aria-hidden="true">
        <Icon size={size === 'lg' ? 22 : size === 'sm' ? 13 : 16} strokeWidth={1.8} />
      </span>
      {showCopy ? (
        <span className="agent-badge__copy">
          <strong>{name}</strong>
          {role ? <span>{role}</span> : null}
        </span>
      ) : (
        <span className="sr-only">{name}</span>
      )}
    </span>
  )
}
