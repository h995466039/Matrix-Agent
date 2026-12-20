// Injected before any page script runs. The React console only knows about
// the `window.relayDesktop` bridge (frontend/src/desktop.ts); this file maps
// that contract onto the Tauri host.
(function () {
  var internals = window.__TAURI_INTERNALS__
  var invoke = function (cmd, args) {
    var current = window.__TAURI_INTERNALS__ || internals
    if (!current || typeof current.invoke !== 'function') {
      return Promise.reject(new Error('Tauri IPC is unavailable'))
    }
    return current.invoke(cmd, args || {})
  }

  var bridge = {
    isDesktop: true,
    platform: /Mac/i.test(navigator.platform || '') ? 'macos' : 'windows',
    minimize: function () {
      invoke('desktop_minimize').catch(function () {})
    },
    toggleMaximize: function () {
      invoke('desktop_toggle_maximize').catch(function () {})
    },
    close: function () {
      invoke('desktop_close').catch(function () {})
    },
    saveTextFile: function (name, content) {
      return invoke('desktop_save_text_file', { name: String(name), content: String(content) })
        .then(function (saved) { return Boolean(saved) })
        .catch(function () { return false })
    },
    notify: function (title, body) {
      invoke('desktop_notify', { title: String(title), body: String(body) }).catch(function () {})
    },
  }

  Object.defineProperty(window, 'relayDesktop', {
    value: Object.freeze(bridge),
    configurable: false,
    enumerable: true,
    writable: false,
  })
})()
