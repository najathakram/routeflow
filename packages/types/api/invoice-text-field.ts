// ─── A new invoice's prefilled text fields (notes, terms): B1579 ───────────────────────────────────────────────────────
//
// W-663 / SA-843: an emptied field is sent explicitly so the server clears it; an omitted one is kept. On a NEW invoice the
// server falls back to the business default only when the key is ABSENT, so a field the staff member saw filled (seeded from
// the default) or typed in, then cleared, must send "" or the deleted default prints anyway. A field nobody touched sends no
// key, so a sale with no default still gets its "Order #N" note. Web and mobile both send through this one helper.

/**
 * The wire value of a clearable text field: the trimmed text when it has any; `""` when it is blank and was seeded or edited
 * (the server stores no text); `undefined` when it is blank and nobody touched it (the server applies its default).
 */
export function clearableTextField(value: string, seededOrEdited: boolean): string | undefined {
  const text = value.trim();
  if (text) return text;
  return seededOrEdited ? "" : undefined;
}
