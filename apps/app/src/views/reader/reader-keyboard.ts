/** Reader shortcuts must not steal keys from controls, links, IME composition, or editable content. */
export function ignoreReaderKey(event: KeyboardEvent): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return true
  const target = event.target instanceof HTMLElement ? event.target : document.activeElement
  if (target instanceof HTMLElement && target.isContentEditable) return true
  return !!target?.closest(
    'input, textarea, select, button, a, summary, [role="button"], [role="slider"], [role="switch"], [role="menuitem"], [role="option"], [contenteditable]'
  )
}
