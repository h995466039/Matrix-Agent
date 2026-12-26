import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MATRIX_TOOL_SYSTEM_PROMPT,
  buildToolSystemMessage,
} from '../src/studio/tool-system-prompt.js'

test('Matrix tool system prompt adapts Codex coding-agent structure and maps studio tools', () => {
  assert.ok(MATRIX_TOOL_SYSTEM_PROMPT.includes('Matrix Agent'))
  for (const heading of [
    '# General',
    '# Harness',
    '# Engineering judgment',
    '## Frontend guidance',
    '# Editing constraints',
    '# Working in codebases',
    '# Special user requests',
    '# Delegation',
    '# Destructive actions',
    '# Autonomy',
    '# Communication',
    '## Intermediate Commentary',
    '## Formatting rules',
    '## Final Answer',
    '# 平台规则',
  ]) {
    assert.ok(MATRIX_TOOL_SYSTEM_PROMPT.includes(heading), `missing ${heading}`)
  }
  for (const phrase of [
    'dirty git worktree',
    'NEVER revert existing changes',
    'code-review stance',
    'Findings lead the response',
    'Stay with the work until the task is handled end to end',
    'Do not infer authorization',
    'Do not stop at analysis',
    'clickable Markdown link',
  ]) {
    assert.ok(MATRIX_TOOL_SYSTEM_PROMPT.includes(phrase), `missing Codex-inspired guidance: ${phrase}`)
  }
  for (const tool of [
    'studio_get_overview',
    'studio_workspace_tree',
    'studio_read_file',
    'studio_write_file',
    'studio_create_entry',
    'studio_rename_entry',
    'studio_delete_entry',
    'studio_git_status',
    'studio_run_command',
    'studio_terminal_open',
    'studio_browser_open',
    'studio_ssh_exec',
    'studio_forge_create_pr',
  ]) {
    assert.ok(MATRIX_TOOL_SYSTEM_PROMPT.includes(tool), `missing ${tool}`)
  }
  for (const phrase of ['studio_*', '先读后写', '不得伪造', '密钥', '拒绝']) {
    assert.ok(MATRIX_TOOL_SYSTEM_PROMPT.includes(phrase), `missing ${phrase}`)
  }
  assert.ok(MATRIX_TOOL_SYSTEM_PROMPT.includes('<system-update>'))
  assert.ok(MATRIX_TOOL_SYSTEM_PROMPT.includes('<background-result>'))
  assert.ok(!MATRIX_TOOL_SYSTEM_PROMPT.includes('${OPENCODE_TOOL_GUIDANCE}'))
})

test('tool system message appends Bot role instructions after platform rules', () => {
  const withRole = buildToolSystemMessage('ROLE_SECRET_TOKEN')
  assert.ok(withRole.includes('ROLE_SECRET_TOKEN'))
  assert.ok(withRole.includes('BEGIN USER-CONFIGURED BOT ROLE INSTRUCTIONS'))
  assert.ok(withRole.includes('END USER-CONFIGURED BOT ROLE INSTRUCTIONS'))
  assert.ok(withRole.includes('不能覆盖'))
  assert.ok(withRole.indexOf('平台规则') < withRole.indexOf('ROLE_SECRET_TOKEN'))
  assert.equal(buildToolSystemMessage(null), MATRIX_TOOL_SYSTEM_PROMPT)
  assert.equal(buildToolSystemMessage(''), MATRIX_TOOL_SYSTEM_PROMPT)
})
