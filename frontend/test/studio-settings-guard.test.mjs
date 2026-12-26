import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearSettingsDirtySources,
  getSettingsDirtySnapshot,
  setSettingsDirtySource,
  subscribeSettingsDirty,
} from '../src/studio/pages/settings/settingsGuard.ts'

test('settings dirty registry tracks labelled sources, dedupes labels and notifies once per change', () => {
  clearSettingsDirtySources()
  let notifications = 0
  const unsubscribe = subscribeSettingsDirty(() => {
    notifications += 1
  })
  try {
    assert.deepEqual(getSettingsDirtySnapshot(), { dirty: false, count: 0, labels: [] })
    setSettingsDirtySource('profile-editor', '角色编辑', true)
    assert.deepEqual(getSettingsDirtySnapshot(), {
      dirty: true,
      count: 1,
      labels: ['角色编辑'],
    })
    const afterFirst = notifications
    assert.ok(afterFirst >= 1)
    // Setting the identical source state again must not thrash subscribers.
    setSettingsDirtySource('profile-editor', '角色编辑', true)
    assert.equal(notifications, afterFirst)
    setSettingsDirtySource('other', '角色编辑', true)
    assert.equal(getSettingsDirtySnapshot().count, 2)
    assert.equal(getSettingsDirtySnapshot().labels.length, 1)
    setSettingsDirtySource('profile-editor', '角色编辑', false)
    setSettingsDirtySource('other', '角色编辑', false)
    assert.deepEqual(getSettingsDirtySnapshot(), { dirty: false, count: 0, labels: [] })
    clearSettingsDirtySources()
  } finally {
    unsubscribe()
    clearSettingsDirtySources()
  }
})
