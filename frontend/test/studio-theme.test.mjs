import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_THEME_CHOICE,
  LEGACY_THEME_KEY,
  STUDIO_PREFS_KEY,
  THEME_CHOICE_KEY,
  getResolvedTheme,
  getThemeChoice,
  initTheme,
  parseThemeChoice,
  readLegacyThemeFromStorage,
  readThemeChoiceFromStorage,
  resetThemeControllerForTests,
  resolveInitialThemeChoice,
  resolveTheme,
  setStoredThemeChoice,
  subscribeTheme,
  writeThemeChoiceToStorage,
} from '../src/studio/theme.ts'

function fakeStorage(initial = {}, { failGet = false, failSet = false } = {}) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    getItem(key) {
      if (failGet) throw new Error('storage unavailable')
      return values.has(key) ? values.get(key) : null
    },
    setItem(key, value) {
      if (failSet) throw new Error('quota exceeded')
      values.set(key, String(value))
    },
  }
}

function fakeMatchMedia(initialMatches) {
  let matches = initialMatches
  const listeners = new Set()
  const query = {
    get matches() {
      return matches
    },
    addEventListener(type, listener) {
      if (type === 'change') listeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === 'change') listeners.delete(listener)
    },
    addListener(listener) {
      listeners.add(listener)
    },
    removeListener(listener) {
      listeners.delete(listener)
    },
  }
  return {
    query,
    setMatches(next) {
      matches = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function installBrowserGlobals({ storage, media }) {
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  globalThis.window = {
    localStorage: storage,
    matchMedia: () => media.query,
  }
  globalThis.document = {
    documentElement: { dataset: {}, style: {} },
  }
  return () => {
    resetThemeControllerForTests()
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
}

test('theme choice parsing and resolution cover dark, light and system', () => {
  assert.equal(parseThemeChoice('dark'), 'dark')
  assert.equal(parseThemeChoice('light'), 'light')
  assert.equal(parseThemeChoice('system'), 'system')
  assert.equal(parseThemeChoice('auto'), null)
  assert.equal(parseThemeChoice(null), null)

  assert.equal(resolveTheme('dark', false), 'dark')
  assert.equal(resolveTheme('light', true), 'light')
  assert.equal(resolveTheme('system', true), 'dark')
  assert.equal(resolveTheme('system', false), 'light')
  assert.equal(DEFAULT_THEME_CHOICE, 'light')
})

test('theme choice storage preserves legacy relay.theme and prefs compatibility', () => {
  assert.equal(readThemeChoiceFromStorage(fakeStorage()), null)
  assert.equal(resolveInitialThemeChoice(fakeStorage()), 'light')

  const explicit = fakeStorage({
    [THEME_CHOICE_KEY]: 'system',
    [LEGACY_THEME_KEY]: 'light',
  })
  assert.equal(readThemeChoiceFromStorage(explicit), 'system')
  assert.equal(resolveInitialThemeChoice(explicit), 'system')

  const legacyPrefs = fakeStorage({
    [LEGACY_THEME_KEY]: 'dark',
    [STUDIO_PREFS_KEY]: JSON.stringify({ theme: 'light', fontScale: 'large' }),
  })
  assert.equal(readLegacyThemeFromStorage(legacyPrefs), 'light')
  assert.equal(resolveInitialThemeChoice(legacyPrefs), 'light')

  const legacyRelay = fakeStorage({ [LEGACY_THEME_KEY]: 'light' })
  assert.equal(resolveInitialThemeChoice(legacyRelay), 'light')

  const broken = fakeStorage({
    [THEME_CHOICE_KEY]: 'neon',
    [STUDIO_PREFS_KEY]: '{bad json',
    [LEGACY_THEME_KEY]: 'dark',
  })
  assert.equal(resolveInitialThemeChoice(broken), 'dark')

  const unavailable = fakeStorage({ [LEGACY_THEME_KEY]: 'light' }, { failGet: true })
  assert.equal(resolveInitialThemeChoice(unavailable), 'light')

  const legacyDark = fakeStorage({ [LEGACY_THEME_KEY]: 'dark' })
  assert.equal(resolveInitialThemeChoice(legacyDark), 'dark')
  const explicitDark = fakeStorage({ [THEME_CHOICE_KEY]: 'dark' })
  assert.equal(resolveInitialThemeChoice(explicitDark), 'dark')

  const target = fakeStorage()
  writeThemeChoiceToStorage(target, 'system')
  assert.equal(target.values.get(THEME_CHOICE_KEY), 'system')
  assert.doesNotThrow(() => writeThemeChoiceToStorage(fakeStorage({}, { failSet: true }), 'light'))
  assert.doesNotThrow(() => writeThemeChoiceToStorage(null, 'light'))
})

test('first-frame theme initialization follows system live and persists system choice', () => {
  const storage = fakeStorage({
    [THEME_CHOICE_KEY]: 'system',
    [STUDIO_PREFS_KEY]: JSON.stringify({ theme: 'dark' }),
  })
  const media = fakeMatchMedia(true)
  const restore = installBrowserGlobals({ storage, media })
  try {
    resetThemeControllerForTests()
    assert.equal(initTheme(), 'dark')
    assert.equal(document.documentElement.dataset.theme, 'dark')
    assert.equal(getThemeChoice(), 'system')
    assert.equal(getResolvedTheme(), 'dark')

    let notified = 0
    const unsubscribe = subscribeTheme(() => {
      notified += 1
    })
    media.setMatches(false)
    assert.equal(getResolvedTheme(), 'light')
    assert.equal(document.documentElement.dataset.theme, 'light')
    assert.equal(getThemeChoice(), 'system')
    assert.equal(storage.values.get(THEME_CHOICE_KEY), 'system')
    assert.equal(notified, 1)

    media.setMatches(true)
    assert.equal(getResolvedTheme(), 'dark')
    assert.equal(document.documentElement.dataset.theme, 'dark')
    assert.equal(notified, 2)

    // A title-bar/settings explicit pick leaves system mode.
    assert.equal(setStoredThemeChoice('light'), 'light')
    assert.equal(getThemeChoice(), 'light')
    assert.equal(storage.values.get(THEME_CHOICE_KEY), 'light')
    assert.equal(document.documentElement.dataset.theme, 'light')
    media.setMatches(false)
    assert.equal(getResolvedTheme(), 'light')
    assert.equal(notified, 3)
    unsubscribe()
  } finally {
    restore()
  }
})

test('legacy relay.theme remains the first-paint fallback when no choice key exists', () => {
  const storage = fakeStorage({ [LEGACY_THEME_KEY]: 'light' })
  const media = fakeMatchMedia(true)
  const restore = installBrowserGlobals({ storage, media })
  try {
    resetThemeControllerForTests()
    assert.equal(initTheme(), 'light')
    assert.equal(document.documentElement.dataset.theme, 'light')
    assert.equal(getThemeChoice(), 'light')
    assert.equal(storage.values.has(THEME_CHOICE_KEY), false)
  } finally {
    restore()
  }
})
