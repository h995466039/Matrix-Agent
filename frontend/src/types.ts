/**
 * The web console consumes the backend wire contract directly so the two sides
 * cannot drift: frontend/src/types.ts is a re-export, never a second copy.
 * UI-only types belong in the component that owns them.
 */
export type * from '../../backend/src/types/domain.js'
export type * from '../../backend/src/cockpit-types.js'
export type * from '../../backend/src/assignment-types.js'
