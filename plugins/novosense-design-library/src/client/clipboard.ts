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
      // Fall through to execCommand fallback (e.g. non-HTTPS HTTP LAN or Firefox ESR permission policy).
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
      // Fall through to prompt fallback.
    } finally {
      textarea.remove()
      previousFocus?.focus({ preventScroll: true })
    }
  }

  if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
    try {
      window.prompt(promptLabel, value)
    } catch {
      // Ignore blocked prompt dialogs.
    }
  }
  return false
}
