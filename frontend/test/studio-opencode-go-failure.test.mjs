import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendOpenCodeFailureGuide,
  classifyOpenCodeFailure,
  openCodeFailureGuide,
  OPENCODE_GO_LOGIN_GUIDE,
  OPENCODE_GO_TEMP_GUIDE,
} from '../src/studio/conversation/opencodeFailure.ts'

test('temp workspace failure is classified separately and never shows the CLI login guide', () => {
  const backendError = {
    code: 'OPENCODE_TEMP_UNAVAILABLE',
    message:
      '无法创建 OpenCode 临时工作目录，请检查应用数据目录/临时目录写入权限或磁盘空间',
  }
  assert.equal(classifyOpenCodeFailure(backendError), 'temp')
  const guide = openCodeFailureGuide(backendError)
  assert.equal(guide, OPENCODE_GO_TEMP_GUIDE)
  assert.match(guide ?? '', /权限/)
  assert.match(guide ?? '', /磁盘空间/)
  assert.notEqual(guide, OPENCODE_GO_LOGIN_GUIDE)
  assert.ok(!(guide ?? '').includes('未安装'))
  assert.ok(!(guide ?? '').includes('登录'))
  const appended = appendOpenCodeFailureGuide(backendError.message, backendError)
  assert.ok(appended.includes(backendError.message))
  assert.ok(appended.includes(OPENCODE_GO_TEMP_GUIDE))
  assert.ok(!appended.includes(OPENCODE_GO_LOGIN_GUIDE))
  assert.equal(appendOpenCodeFailureGuide(appended, backendError), appended)
})

test('message-only temp failure (lastError string) is classified without leaking into login guidance', () => {
  const message =
    '生成失败：无法创建 OpenCode 临时工作目录，请检查应用数据目录/临时目录写入权限或磁盘空间'
  assert.equal(classifyOpenCodeFailure(message), 'temp')
  assert.equal(openCodeFailureGuide(message), OPENCODE_GO_TEMP_GUIDE)
  assert.notEqual(openCodeFailureGuide(message), OPENCODE_GO_LOGIN_GUIDE)
})

test('only explicit CLI missing, auth/login and CLI start failures show the login guide', () => {
  const loginInputs = [
    { code: 'OPENCODE_CLI_NOT_FOUND', message: '未找到本机已登录的 OpenCode CLI。' },
    { code: 'OPENCODE_CLI_START_FAILED', message: '无法启动本机 OpenCode CLI。' },
    { code: 'OPENCODE_CLI_AUTH_REQUIRED', message: '需要登录 OpenCode Go。' },
    {
      code: 'OPENCODE_CLI_MODEL_UNAVAILABLE',
      message: 'OpenCode 找不到模型 opencode-go/deepseek-v4.1-flash（类型：provider.no-route）。',
    },
    {
      code: 'OPENCODE_CLI_AUTH_FAILED',
      message: 'OpenCode 登录已失效或尚未连接 OpenCode Go（类型：provider.auth，HTTP 401）。',
    },
    'OpenCode 登录已失效或尚未连接 OpenCode Go，请在终端运行 opencode 并通过 /connect 重新连接。',
    '未找到本机已登录的 OpenCode CLI。',
    '无法启动本机 OpenCode CLI。',
    'OpenCode Go 未登录，请先登录后重试。',
    'OpenCode 认证失败，请重新登录。',
    '本机未检测到 OpenCode CLI。',
    '本机未安装 OpenCode CLI。',
  ]
  for (const input of loginInputs) {
    assert.equal(classifyOpenCodeFailure(input), 'login', JSON.stringify(input))
    assert.equal(openCodeFailureGuide(input), OPENCODE_GO_LOGIN_GUIDE, JSON.stringify(input))
  }
})

test('generic OpenCode generation errors and unrelated failures do not append login or temp guidance', () => {
  const otherInputs = [
    { code: 'OPENCODE_CLI_FAILED', message: '本机 OpenCode 生成失败。' },
    { code: 'INTERRUPTED', message: '服务重启，生成已中断。' },
    { code: 'PROVIDER_TIMEOUT', message: '模型服务响应超时。' },
    '附件太大，无法发送。',
    '',
    null,
    undefined,
  ]
  for (const input of otherInputs) {
    assert.equal(classifyOpenCodeFailure(input), 'other', JSON.stringify(input))
    assert.equal(openCodeFailureGuide(input), null, JSON.stringify(input))
    assert.equal(appendOpenCodeFailureGuide('原始错误', input), '原始错误')
  }
})

test('OpenCode Go fixed descriptor exposes low/medium/high reasoning options for the composer dropdown', async () => {
  const mod = await import('../../backend/src/studio/opencode-go.ts')
  const descriptor = mod.opencodeGoModelDescriptor()
  assert.deepEqual(descriptor.reasoningOptions, ['low', 'medium', 'high'])
  const limits = mod.opencodeGoModelLimits()
  assert.equal(limits.reasoning, true)
  assert.equal(limits.reasoningEffort, null)
})
