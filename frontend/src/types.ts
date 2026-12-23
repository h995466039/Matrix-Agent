/**
 * The web console consumes the backend wire contract directly so the two sides
 * cannot drift: frontend/src/types.ts is a re-export, never a second copy.
 * UI-only types belong in the component that owns them.
 */
export type * from '../../backend/src/types/domain.js'
export type * from '../../backend/src/types/studio.js'
export type * from '../../backend/src/types/work-conversation.js'
export type * from '../../backend/src/types/conversation.js'
export type * from '../../backend/src/delivery/types.js'
export type * from '../../backend/src/cockpit-types.js'
export type * from '../../backend/src/assignment-types.js'

declare module '../../backend/src/types/work-conversation.js' {
  interface ContextRef {
    nodeId?: string
    stepId?: string
    attemptId?: string
    contractId?: string
    contractRevision?: number
  }
}
