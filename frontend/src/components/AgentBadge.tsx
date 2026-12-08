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

// Generated crew insignia for the built-in profiles. Custom profiles keep the
// selectable Lucide icon so the form stays deterministic and dependency free.
const portraitMap: Record<string, string> = {
  'AGT-ATLAS': '/art/agents/atlas.webp',
  'AGT-FORGE': '/art/agents/forge.webp',
  'AGT-SENTINEL': '/art/agents/sentinel.webp',
  'AGT-SCOUT': '/art/agents/scout.webp',
}

// Cards use the same insignia as a faint embossed watermark, so the artwork
// reads as part of the interface instead of a thumbnail bolted onto a badge.
export function agentPortrait(agentId?: string): string | undefined {
  return agentId ? portraitMap[agentId] : undefined
}

interface AgentBadgeProps {
  name: string
  agentId?: string
  icon?: AgentIcon
  accent?: AgentAccent
  role?: string
  size?: 'sm' | 'md' | 'lg'
  showCopy?: boolean
}

export function AgentBadge({
  name,
  agentId,
  icon = 'bot',
  accent = 'amber',
  role,
  size = 'md',
  showCopy = true,
}: AgentBadgeProps) {
  const Icon = iconMap[icon] ?? Bot
  const portrait = agentId ? portraitMap[agentId] : undefined
  return (
    <span className={`agent-badge agent-badge--${size} agent-accent--${accent}`}>
      <span
        className={`agent-badge__mark ${portrait ? 'agent-badge__mark--portrait' : ''}`}
        aria-hidden="true"
      >
        {portrait ? (
          <img className="agent-badge__portrait" src={portrait} alt="" loading="lazy" />
        ) : (
          <Icon size={size === 'lg' ? 22 : size === 'sm' ? 13 : 16} strokeWidth={1.8} />
        )}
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
