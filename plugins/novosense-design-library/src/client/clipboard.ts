/**
 * Firefox ESR 140-safe clipboard copy helper:
 * 1. `navigator.clipboard.writeText` (secure context)
 * 2. Offscreen `<textarea>` + `document.execCommand('copy')`
 * 3. `window.prompt` manual-copy fallback (returns `false` so callers don't show a false green check)
 */
export async function copyTextToClipboard(value: string, promptLabel: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch {
      // allow-silent-catch: Browser permissions can deny clipboard access. Try copying the textarea selection below.
    }
  }

  if (typeof document !== 'undefined' && document.body) {
    const textarea = document.createElement('textarea')
    textarea.value = value
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '0'
    textarea.style.left = '0'
    textarea.style.width = '1px'
    textarea.style.height = '1px'
    textarea.style.opacity = '0'
    textarea.style.pointerEvents = 'none'
    document.body.appendChild(textarea)
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    try {
      textarea.focus({ preventScroll: true })
      textarea.select()
      textarea.setSelectionRange(0, value.length)
      const copied = typeof document.execCommand === 'function' && document.execCommand('copy')
      if (copied) return true
    } catch {
      // allow-silent-catch: If selection copying is blocked, offer the text in a manual-copy prompt.
    } finally {
      textarea.remove()
      previousFocus?.focus({ preventScroll: true })
    }
  }

  if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
    try {
      window.prompt(promptLabel, value)
    } catch {
      // allow-silent-catch: Sandboxed frames can block the manual-copy prompt. Return false so the caller reports copy failure.
    }
  }
  return false
}
