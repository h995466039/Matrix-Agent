/**
 * Clipboard helper shared by conversation copy actions. Tries the async
 * Clipboard API first and falls back to a hidden selection + execCommand copy
 * for insecure contexts or browsers that reject clipboard writes. The fallback
 * restores focus to the control that triggered the copy.
 */

export interface ClipboardEnvironment {
  writeText?: (text: string) => Promise<void>
  execCommandCopy?: (text: string) => boolean
}

function defaultEnvironment(): ClipboardEnvironment {
  const clipboard =
    typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  const writeText =
    clipboard && typeof clipboard.writeText === 'function'
      ? clipboard.writeText.bind(clipboard)
      : undefined

  const execCommandCopy =
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function' &&
    typeof document.execCommand === 'function'
      ? (text: string) => {
          const previousFocus =
            document.activeElement instanceof HTMLElement ? document.activeElement : null
          const textarea = document.createElement('textarea')
          textarea.value = text
          textarea.setAttribute('readonly', '')
          textarea.setAttribute('aria-hidden', 'true')
          textarea.tabIndex = -1
          textarea.style.position = 'fixed'
          textarea.style.top = '0'
          textarea.style.left = '-9999px'
          textarea.style.opacity = '0'
          const host = document.body ?? document.documentElement
          let copied = false
          try {
            host.appendChild(textarea)
            textarea.focus({ preventScroll: true })
            textarea.select()
            textarea.setSelectionRange(0, textarea.value.length)
            copied = document.execCommand('copy') === true
          } catch {
            copied = false
          } finally {
            textarea.remove()
            if (previousFocus && previousFocus.isConnected) {
              previousFocus.focus({ preventScroll: true })
            }
          }
          return copied
        }
      : undefined

  return { writeText, execCommandCopy }
}

export async function copyTextToClipboard(
  text: string,
  environment?: ClipboardEnvironment,
): Promise<boolean> {
  const env = environment ?? defaultEnvironment()
  if (typeof text !== 'string') return false
  if (env.writeText) {
    try {
      await env.writeText(text)
      return true
    } catch {
      // Fall through to the legacy selection copy path.
    }
  }
  if (env.execCommandCopy) {
    try {
      return env.execCommandCopy(text) === true
    } catch {
      return false
    }
  }
  return false
}
