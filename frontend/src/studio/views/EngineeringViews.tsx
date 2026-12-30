import type { ConversationProjection } from '../../types'
import type { StudioConversationView, StudioLens } from '../types'
import PlanView from './PlanView'
import ReviewView from './ReviewView'
import TeamView from './TeamViews'
import './views.css'

export interface EngineeringViewProps {
  view: StudioConversationView
  lens: StudioLens
  projection: ConversationProjection | null
  conversationId: string | null
  onChanged: () => void
  onOpenReply: (itemId: string) => void
}

export default function EngineeringView({
  view,
  lens,
  projection,
  conversationId,
  onChanged,
  onOpenReply,
}: EngineeringViewProps) {
  if (view === 'plan') {
    return (
      <PlanView
        projection={projection}
        conversationId={conversationId}
        onChanged={onChanged}
        onOpenReply={onOpenReply}
      />
    )
  }
  if (view === 'review') {
    return <ReviewView projection={projection} conversationId={conversationId} onChanged={onChanged} />
  }
  if (view === 'team' || view === 'swarm') {
    return (
      <TeamView
        view={view}
        lens={lens}
        projection={projection}
        conversationId={conversationId}
        onChanged={onChanged}
      />
    )
  }
  return null
}
