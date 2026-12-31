/**
 * A Modal's `onInteractOutside` for a window that had no height limit: full-width and scrolling, it used to
 * cover the whole screen, so there was no outside to tap. Capping it must not let a stray tap on the strip
 * above it drop what was typed (W-2971).
 */
export function keepScreenFillingWindow(event: Event) {
  // The window on top: the last open Radix one (they append to <body> in the order they open). The signed-out
  // sheet and other hand-rolled `role="dialog"` markup carry no `data-state`, wherever they sit in the page.
  const dialog = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"][data-state="open"]'),
  ).pop();
  const body = dialog?.querySelector<HTMLElement>(":scope > .overflow-y-auto");
  if (!dialog || !body) return;
  if (dialog.offsetWidth >= window.innerWidth && body.scrollHeight > body.clientHeight) {
    event.preventDefault();
  }
}

/** A Modal's `onEscapeKeyDown`: Escape in a search field with its list open closes that list (the field does it), not the window. */
export function closeListFirst(event: KeyboardEvent) {
  const field = event.target instanceof Element ? event.target : null;
  if (field?.matches('[role="combobox"][aria-expanded="true"]')) event.preventDefault();
}
