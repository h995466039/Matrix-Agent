import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isStudioDeepLinkPage,
  isStudioPageSurface,
  parseStudioHash,
  studioHashFor,
  studioPageLabel,
} from '../src/studio/studioRoutes.ts'

test('parseStudioHash resolves new top-level pages and deep links', () => {
  const fleet = parseStudioHash('#/fleet')
  assert.equal(fleet.known, true)
  assert.equal(fleet.page, 'fleet')
  assert.equal(fleet.workspaceId, null)
  assert.equal(fleet.sessionId, null)
  assert.equal(fleet.runId, null)

  const workspaces = parseStudioHash('#/workspaces')
  assert.equal(workspaces.page, 'workspaces')
  assert.equal(workspaces.workspaceId, null)

  const workspace = parseStudioHash('#/workspaces/SPC-123')
  assert.equal(workspace.known, true)
  assert.equal(workspace.page, 'workspaces')
  assert.equal(workspace.workspaceId, 'SPC-123')

  const encodedWorkspace = parseStudioHash('#/workspaces/SPC%2Fweird%20id?tab=repos')
  assert.equal(encodedWorkspace.workspaceId, 'SPC/weird id')

  const agents = parseStudioHash('#/agents')
  assert.equal(agents.page, 'agents')
  assert.equal(agents.sessionId, null)

  const session = parseStudioHash('#/agents/sessions/AGS-9')
  assert.equal(session.known, true)
  assert.equal(session.page, 'agents')
  assert.equal(session.sessionId, 'AGS-9')

  const collab = parseStudioHash('#/collab')
  assert.equal(collab.page, 'collab')
  assert.equal(collab.runId, null)

  const run = parseStudioHash('#/collab/RUN-7?tab=workers')
  assert.equal(run.known, true)
  assert.equal(run.page, 'collab')
  assert.equal(run.runId, 'RUN-7')

  const workers = parseStudioHash('#/workers')
  assert.equal(workers.known, false)
})

test('parseStudioHash keeps legacy routes and conversation deep links working', () => {
  for (const hash of ['#/spaces', '#/orchestration', '#/automations', '#/library']) {
    const route = parseStudioHash(hash)
    assert.equal(route.known, true, hash)
    assert.equal(route.page, hash.slice(2))
    assert.equal(route.workspaceId, null)
    assert.equal(route.sessionId, null)
  }

  const settings = parseStudioHash('#/settings?section=agents')
  assert.equal(settings.page, 'settings')
  assert.equal(settings.settingsSection, 'agents')

  const defaultSettings = parseStudioHash('#/settings')
  assert.equal(defaultSettings.settingsSection, 'look')

  const conversation = parseStudioHash('#/conversations/CNV-1?at=42')
  assert.equal(conversation.known, true)
  assert.equal(conversation.page, 'conversation')
  assert.equal(conversation.conversationId, 'CNV-1')

  const conversationHome = parseStudioHash('#/conversations')
  assert.equal(conversationHome.known, true)
  assert.equal(conversationHome.conversationId, null)

  for (const empty of ['', '#', '#/', null, undefined]) {
    const route = parseStudioHash(empty)
    assert.equal(route.known, true)
    assert.equal(route.page, 'conversation')
    assert.equal(route.conversationId, null)
  }

  // The pre-existing `#/spaces` route is not confused with workspaces.
  assert.equal(parseStudioHash('#/spaces').page, 'spaces')
  // Unknown hashes stay unknown so the store can leave the current page alone.
  const unknown = parseStudioHash('#/unknown/page')
  assert.equal(unknown.known, false)
  assert.equal(unknown.page, 'conversation')
})

test('studioHashFor builds canonical hashes and round-trips deep links', () => {
  assert.equal(studioHashFor('conversation'), '#/conversations')
  assert.equal(studioHashFor('conversation', { conversationId: 'CNV-1' }), '#/conversations/CNV-1')
  assert.equal(studioHashFor('fleet'), '#/fleet')
  assert.equal(studioHashFor('workspaces'), '#/workspaces')
  assert.equal(studioHashFor('workspaces', { workspaceId: 'SPC/1' }), '#/workspaces/SPC%2F1')
  assert.equal(studioHashFor('agents'), '#/agents')
  assert.equal(studioHashFor('agents', { sessionId: 'AGS-1' }), '#/agents/sessions/AGS-1')
  assert.equal(studioHashFor('collab'), '#/collab')
  assert.equal(studioHashFor('collab', { runId: 'RUN-1' }), '#/collab/RUN-1')
  assert.equal(studioHashFor('settings'), '#/settings?section=look')
  assert.equal(studioHashFor('settings', { settingsSection: 'agents' }), '#/settings?section=agents')
  assert.equal(studioHashFor('spaces'), '#/spaces')

  for (const input of [
    studioHashFor('workspaces', { workspaceId: 'SPC/1' }),
    studioHashFor('agents', { sessionId: 'AGS 1' }),
    studioHashFor('collab', { runId: 'RUN-1' }),
  ]) {
    const route = parseStudioHash(input)
    assert.equal(route.known, true, input)
    assert.equal(studioHashFor(route.page, route), input.replace(/%20/g, '%20'))
  }
})

test('page helpers describe surfaces and labels', () => {
  assert.equal(isStudioPageSurface('conversation'), false)
  for (const page of ['fleet', 'workspaces', 'agents', 'collab', 'spaces']) {
    assert.equal(isStudioPageSurface(page), true)
  }
  assert.equal(isStudioDeepLinkPage('workspaces'), true)
  assert.equal(isStudioDeepLinkPage('agents'), true)
  assert.equal(isStudioDeepLinkPage('collab'), true)
  assert.equal(isStudioDeepLinkPage('fleet'), false)
  assert.equal(studioPageLabel('fleet'), 'Fleet 舰队')
  assert.equal(studioPageLabel('agents'), 'Agents')
  assert.equal(studioPageLabel('collab'), 'Collab 协作')
})
