import type { InvoiceSettingsDto, InvoiceTemplateSection } from "@routeflow/types";

/**
 * W-1486 PR-1 (R3): the invoice template's draft, as pure functions over the section list. The editor keeps the
 * stored values (`savedValues`) and the person's edits apart; nothing is written until Save, and Save sends only the
 * fields that differ (`toPatchBodies`): switches and seeds to `PATCH /settings/invoice`, `settings` texts to
 * `PATCH /settings`.
 */

export type TemplateValues = Record<string, boolean | string>;

type Stored = Readonly<Record<string, unknown>> | undefined;

/** Where each field the list controls is saved. Rows with no field (locked, link, pending) are not here. */
function fieldStores(
  sections: readonly InvoiceTemplateSection[],
): Map<string, "invoice" | "settings"> {
  const stores = new Map<string, "invoice" | "settings">();
  for (const { control: c } of sections) {
    if (c.kind === "switch" || c.kind === "seed") stores.set(c.field, "invoice");
    else if (c.kind === "text") stores.set(c.field, c.store);
  }
  return stores;
}

/** The stored value of every field the list controls: switches and seeds false when absent, texts "" when absent. */
export function savedValues(
  sections: readonly InvoiceTemplateSection[],
  invoice: Partial<InvoiceSettingsDto> | undefined,
  settings: Stored,
): TemplateValues {
  const out: TemplateValues = {};
  const inv = invoice as Stored;
  for (const { control: c } of sections) {
    if (c.kind === "switch" || c.kind === "seed") out[c.field] = inv?.[c.field] === true;
    else if (c.kind === "text") {
      const v = (c.store === "settings" ? settings : inv)?.[c.field];
      out[c.field] = typeof v === "string" ? v : "";
    }
  }
  return out;
}

/** A switch's box is checked when its section prints: a hide* key when off, a show* key when on. */
export const switchChecked = (c: { shownWhenAbsent: boolean }, stored: boolean): boolean =>
  c.shownWhenAbsent ? !stored : stored;

/** The stored value a box means. */
export const switchStored = (c: { shownWhenAbsent: boolean }, checked: boolean): boolean =>
  c.shownWhenAbsent ? !checked : checked;

/** The edited fields whose value differs from the stored one, in edit order. */
export function editedFields(saved: TemplateValues, edits: TemplateValues): string[] {
  return Object.keys(edits).filter((f) => f in saved && edits[f] !== saved[f]);
}

export interface PatchBodies {
  invoice?: Record<string, boolean | string>;
  settings?: Record<string, string>;
}

/** Only the fields that differ, each in the body of the endpoint that stores it; a store with none is left out. */
export function toPatchBodies(
  sections: readonly InvoiceTemplateSection[],
  saved: TemplateValues,
  edits: TemplateValues,
): PatchBodies {
  const stores = fieldStores(sections);
  const bodies: PatchBodies = {};
  for (const f of editedFields(saved, edits)) {
    const store = stores.get(f);
    if (store === "invoice") (bodies.invoice ??= {})[f] = edits[f];
    else if (store === "settings") (bodies.settings ??= {})[f] = String(edits[f]);
  }
  return bodies;
}
