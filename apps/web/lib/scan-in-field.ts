/**
 * What was typed or scanned into a field that still shows `shown` (a product's name), read at the cursor: a click can
 * put the cursor inside the name. The whole text when the name is no longer there around it.
 */
export function typedInto(input: HTMLInputElement, shown: string): string {
  const text = input.value;
  const end = input.selectionStart ?? text.length;
  const start = shown.length - (text.length - end);
  const around = start >= 0 && start <= end && text.slice(0, start) + text.slice(end) === shown;
  return around ? text.slice(start, end) : text;
}
