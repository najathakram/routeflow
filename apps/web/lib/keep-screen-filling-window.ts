/**
 * A Modal's `onInteractOutside` for a window that had no height limit: full-width and scrolling, it used to
 * cover the whole screen, so there was no outside to tap. Capping it must not let a stray tap on the strip
 * above it drop what was typed (W-2971).
 */
export function keepScreenFillingWindow(event: Event) {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  const body = dialog?.querySelector<HTMLElement>(":scope > .overflow-y-auto");
  if (!dialog || !body) return;
  if (dialog.offsetWidth >= window.innerWidth && body.scrollHeight > body.clientHeight) {
    event.preventDefault();
  }
}
