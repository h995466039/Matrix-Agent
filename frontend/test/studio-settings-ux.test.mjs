import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SETTINGS_BENCH_WIDTH_AUTO,
  SETTINGS_BENCH_WIDTH_MAX,
  SETTINGS_BENCH_WIDTH_MIN,
  SETTINGS_NAV_WIDTH_AUTO,
  SETTINGS_NAV_WIDTH_MAX,
  SETTINGS_NAV_WIDTH_MIN,
  clampSettingsWidth,
  countSettingsMatches,
  filterSettingsGroups,
  filterSettingsShortcuts,
  formatSettingsSearchStatus,
  formatSettingsWidth,
  isDefaultLookSettings,
  isMacShortcutPlatform,
  isSettingsSearchShortcut,
  isTypingTarget,
  localizeShortcutKey,
  settingsWidthSliderValue,
} from '../src/studio/pages/settings/settingsUx.ts'
import {
  clearSettingsDirtySources,
  getSettingsDirtySnapshot,
  setSettingsDirtySource,
  subscribeSettingsDirty,
} from '../src/studio/pages/settings/settingsGuard.ts'

const GROUPS = [
  {
    heading: '界面',
    items: [
      { key: 'look', label: '外观', keywords: '主题 字号 reduced motion' },
      { key: 'keys', label: '快捷键', keywords: '键盘 Ctrl F 搜索' },
    ],
  },
  {
    heading: '开发环境',
    items: [
      { key: 'access', label: '权限与连接', keywords: 'MCP 刷新 筛选会话' },
    ],
  },
]

test('settings search filters groups by label, keywords and key', () => {
  assert.deepEqual(
    filterSettingsGroups(GROUPS, '  CTRL f ').map((group) => group.items.map((item) => item.key)),
    [['keys']],
  )
  assert.deepEqual(
    filterSettingsGroups(GROUPS, '筛选').map((group) => group.heading),
    ['开发环境'],
  )
  assert.deepEqual(
    filterSettingsGroups(GROUPS, 'access').map((group) => group.items.map((item) => item.key)),
    [['access']],
  )
  assert.deepEqual(
    filterSettingsGroups(GROUPS, 'missing').map((group) => group.heading),
    [],
  )
  const empty = filterSettingsGroups(GROUPS, '')
  assert.equal(empty.length, 2)
  assert.equal(countSettingsMatches(empty), 3)
  assert.equal(countSettingsMatches(filterSettingsGroups(GROUPS, '搜索')), 1)
})

test('settings search status text covers counts and no-match', () => {
  assert.equal(formatSettingsSearchStatus('', 0), '')
  assert.equal(formatSettingsSearchStatus('   ', 3), '')
  assert.equal(formatSettingsSearchStatus('a', 2), '2 项匹配')
  assert.equal(formatSettingsSearchStatus('a', 0), '无匹配')
})

test('settings search shortcut ignores typing targets and respects modifiers', () => {
  for (const target of [
    { tagName: 'INPUT' },
    { tagName: 'textarea' },
    { tagName: 'SELECT' },
    { tagName: 'DIV', isContentEditable: true },
    { tagName: 'DIV', getAttribute: (name) => (name === 'contenteditable' ? 'true' : null) },
  ]) {
    assert.equal(isTypingTarget(target), true)
    assert.equal(isSettingsSearchShortcut({ key: 'f', ctrlKey: true, target }), false)
    assert.equal(isSettingsSearchShortcut({ key: '/', target }), false)
  }
  assert.equal(isTypingTarget(null), false)
  assert.equal(isTypingTarget({ tagName: 'DIV' }), false)

  const idle = { tagName: 'BUTTON' }
  assert.equal(isSettingsSearchShortcut({ key: '/', target: idle }), true)
  assert.equal(isSettingsSearchShortcut({ key: 'f', ctrlKey: true, target: idle }), true)
  assert.equal(isSettingsSearchShortcut({ key: 'F', metaKey: true, target: idle }), true)
  assert.equal(isSettingsSearchShortcut({ key: 'f', ctrlKey: true, altKey: true, target: idle }), false)
  assert.equal(isSettingsSearchShortcut({ key: 'f', ctrlKey: true, shiftKey: true, target: idle }), false)
  assert.equal(isSettingsSearchShortcut({ key: 'f', target: idle }), false)
  assert.equal(isSettingsSearchShortcut({ key: '/', ctrlKey: true, target: idle }), false)
  assert.equal(isSettingsSearchShortcut({ key: '/', metaKey: true, target: idle }), false)
  assert.equal(isSettingsSearchShortcut({ key: '/', shiftKey: true, target: idle }), false)
  assert.equal(isSettingsSearchShortcut({ key: 'k', ctrlKey: true, target: idle }), false)
})

test('layout width helpers keep slider values valid for auto and closed panes', () => {
  assert.equal(SETTINGS_NAV_WIDTH_MIN, 212)
  assert.equal(SETTINGS_NAV_WIDTH_MAX, 368)
  assert.equal(SETTINGS_BENCH_WIDTH_MIN, 340)
  assert.equal(SETTINGS_BENCH_WIDTH_MAX, 740)

  assert.equal(clampSettingsWidth(100, 212, 368), 212)
  assert.equal(clampSettingsWidth(999, 212, 368), 368)
  assert.equal(clampSettingsWidth(260.6, 212, 368), 261)
  assert.equal(clampSettingsWidth(Number.NaN, 340, 740), 340)

  assert.equal(settingsWidthSliderValue(0, 212, 368, SETTINGS_NAV_WIDTH_AUTO), 248)
  assert.equal(settingsWidthSliderValue(0, 340, 740, SETTINGS_BENCH_WIDTH_AUTO), 480)
  assert.equal(settingsWidthSliderValue(-10, 340, 740, SETTINGS_BENCH_WIDTH_AUTO), 480)
  assert.equal(settingsWidthSliderValue(300, 212, 368, SETTINGS_NAV_WIDTH_AUTO), 300)
  assert.equal(settingsWidthSliderValue(900, 340, 740, SETTINGS_BENCH_WIDTH_AUTO), 740)

  assert.equal(formatSettingsWidth(0), '自动')
  assert.equal(formatSettingsWidth(-5), '自动')
  assert.equal(formatSettingsWidth(Number.NaN), '自动')
  assert.equal(formatSettingsWidth(264), '264 px')
})

test('look defaults require light theme, standard font and reduced motion off', () => {
  assert.equal(
    isDefaultLookSettings({ themeChoice: 'light', fontScale: 'standard', reducedMotion: false }),
    true,
  )
  assert.equal(
    isDefaultLookSettings({ themeChoice: 'dark', fontScale: 'standard', reducedMotion: false }),
    false,
  )
  assert.equal(
    isDefaultLookSettings({ themeChoice: 'system', fontScale: 'standard', reducedMotion: false }),
    false,
  )
  assert.equal(
    isDefaultLookSettings({ themeChoice: 'light', fontScale: 'large', reducedMotion: false }),
    false,
  )
  assert.equal(
    isDefaultLookSettings({ themeChoice: 'light', fontScale: 'standard', reducedMotion: true }),
    false,
  )
})

test('shortcut platform localization and filtering', () => {
  assert.equal(isMacShortcutPlatform('MacIntel', ''), true)
  assert.equal(isMacShortcutPlatform('Win32', 'Windows NT'), false)
  assert.equal(localizeShortcutKey('Ctrl', true), '⌘')
  assert.equal(localizeShortcutKey('Alt', true), '⌥')
  assert.equal(localizeShortcutKey('Ctrl', false), 'Ctrl')
  assert.equal(localizeShortcutKey('Alt', false), 'Alt')

  const items = [
    { name: '会话内搜索', keys: ['Ctrl', 'F'] },
    { name: '上一条 / 下一条我的消息', keys: ['Alt', '↑ / ↓'] },
    { name: '插话到当前任务（活动工程任务）', keys: ['Ctrl', 'Enter'] },
  ]
  assert.equal(filterSettingsShortcuts(items, '', true).length, 3)
  assert.deepEqual(
    filterSettingsShortcuts(items, '搜索', true).map((item) => item.name),
    ['会话内搜索'],
  )
  assert.deepEqual(
    filterSettingsShortcuts(items, '⌘', true).map((item) => item.name),
    ['会话内搜索', '插话到当前任务（活动工程任务）'],
  )
  assert.deepEqual(
    filterSettingsShortcuts(items, '⌘', false).map((item) => item.name),
    [],
  )
  assert.deepEqual(
    filterSettingsShortcuts(items, 'alt', false).map((item) => item.name),
    ['上一条 / 下一条我的消息'],
  )
  assert.deepEqual(
    filterSettingsShortcuts(items, '活动工程', true).map((item) => item.name),
    ['插话到当前任务（活动工程任务）'],
  )
})

test('settings dirty store tracks labels, notifies subscribers and clears', () => {
  clearSettingsDirtySources()
  assert.deepEqual(getSettingsDirtySnapshot(), { dirty: false, count: 0, labels: [] })

  let notifications = 0
  const unsubscribe = subscribeSettingsDirty(() => {
    notifications += 1
  })
  try {
    setSettingsDirtySource('profile', '角色编辑', true)
    assert.equal(getSettingsDirtySnapshot().dirty, true)
    assert.equal(getSettingsDirtySnapshot().count, 1)
    assert.deepEqual(getSettingsDirtySnapshot().labels, ['角色编辑'])

    setSettingsDirtySource('model', '模型编辑', true)
    assert.equal(getSettingsDirtySnapshot().count, 2)
    assert.deepEqual(getSettingsDirtySnapshot().labels, ['角色编辑', '模型编辑'])

    setSettingsDirtySource('profile', '角色资料', true)
    assert.deepEqual(getSettingsDirtySnapshot().labels, ['角色资料', '模型编辑'])

    setSettingsDirtySource('profile', '角色资料', false)
    assert.deepEqual(getSettingsDirtySnapshot(), {
      dirty: true,
      count: 1,
      labels: ['模型编辑'],
    })

    const before = notifications
    setSettingsDirtySource('model', '模型编辑', false)
    assert.equal(notifications, before + 1)
    assert.deepEqual(getSettingsDirtySnapshot(), { dirty: false, count: 0, labels: [] })

    setSettingsDirtySource('profile', '角色资料', true)
    assert.equal(getSettingsDirtySnapshot().dirty, true)
    clearSettingsDirtySources()
    assert.deepEqual(getSettingsDirtySnapshot(), { dirty: false, count: 0, labels: [] })
  } finally {
    unsubscribe()
    clearSettingsDirtySources()
  }
})
