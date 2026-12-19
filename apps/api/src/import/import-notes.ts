/**
 * W-2410: every import warning is an ImportNote (`text` says what the row does, `next` says what to do and where; the
 * message standard, .claude/MESSAGE-STANDARD.md). The only door for a warning is `addNote`: it keeps the typed `notes`
 * and the joined `warnings` strings (`text + " " + next`) that an older web still reads in step. The words live here.
 */
import { round4, roundMoney } from "@routeflow/pricing";
import type { ImportNote } from "@routeflow/types";

/** What a run (or a row plan) collects: the typed notes and, beside them, the joined strings. */
export interface NoteSink {
  warnings: string[];
  notes: ImportNote[];
}

export const newNoteSink = (): NoteSink => ({ warnings: [], notes: [] });

export const noteLine = (n: ImportNote): string => `${n.text} ${n.next}`;

/** The one door: `first` puts the note at the top of the list (a count that reads before a long list). */
export function addNote(target: NoteSink, note: ImportNote, opts?: { first?: boolean }): void {
  if (opts?.first) {
    target.notes.unshift(note);
    target.warnings.unshift(noteLine(note));
  } else {
    target.notes.push(note);
    target.warnings.push(noteLine(note));
  }
}

/** A row's note as the file-level list shows it: the row and its label first. */
export const rowNote = (rowNumber: number, label: string, n: ImportNote): ImportNote => ({
  text: `Row ${rowNumber} (${label}): ${n.text}`,
  next: n.next,
});

export function addRowNotes(
  target: NoteSink,
  rowNumber: number,
  label: string,
  notes: readonly ImportNote[],
): void {
  for (const n of notes) addNote(target, rowNote(rowNumber, label, n));
}

/** The plan row's `warnings` and `notes`, or nothing when the row has none. */
export const planNotes = (notes: readonly ImportNote[]) =>
  notes.length > 0 ? { warnings: notes.map(noteLine), notes: [...notes] } : {};

export const money = (v: unknown) => roundMoney(Number(v)).toFixed(2);

// --- price ladder and pack (import-price-ladder.ts) ---

export const tierAboveRateNote = (tierLabel: string, tier: number, rate: number): ImportNote => ({
  text: `${tierLabel} will be ${money(tier)}, above the Rate ${money(rate)}.`,
  next: `Lower ${tierLabel} in the file, or raise the Rate, then import again.`,
});

export const stockKeptNote = (stock: number, n: number): ImportNote => ({
  text: `Stock ${stock} is kept as ${stock} pieces (${round4(stock / n)} cases of ${n}).`,
  next: "If it was counted in cases, set it again with the inventory import.",
});

export const packCostAboveRateNote = (
  cost: number,
  n: number,
  box: number,
  rate: unknown,
): ImportNote => ({
  text: `Cost ${cost} x Units Per Box ${n} = ${money(box)} is above the Rate ${money(rate)}. Cost is for one piece.`,
  next: `If ${cost} is the cost of the whole box, put it in the Cost per box column.`,
});

export const boxCostAboveRateNote = (cell: string, rate: unknown): ImportNote => ({
  text: `Cost per box ${cell} is above the Rate ${money(rate)}.`,
  next: "Check both figures in the file, then import again.",
});

export const PACK_COST_ABOVE_PIECE_NOTE: ImportNote = {
  text: "Cost is above the price of one piece (Rate divided by Units Per Box), so it may be the cost of a whole box.",
  next: "If so, put it in the Cost per box column, or correct it in the product editor.",
};

export const boxCostDividedNote = (
  cell: string,
  whose: string,
  n: number,
  piece: number,
): ImportNote => ({
  text: `Cost per box ${cell} was divided by ${whose} Units Per Box (${n}): ${piece} per piece.`,
  next: "Check the cost in this preview before you import.",
});

export const boxCostSavedAsNote = (cell: string, piece: number, shows: number): ImportNote => ({
  text: `Cost per box ${cell} is saved as ${piece} per piece, which shows as ${shows.toFixed(2)} per box.`,
  next: "Check that figure in this preview before you import.",
});

// --- products import rows (import.service.ts) ---

export const categoryFromSubcategoryNote: ImportNote = {
  text: "The category cell is not used: a regulated product takes its category from its subcategory.",
  next: "Change the subcategory in the product editor if the category is wrong.",
};

export const pricePackChangedNote: ImportNote = {
  text: "Price per unit not imported: pack changed since this export.",
  next: "Export the products again, then put the price in the new file.",
};

export const variantNameIgnoredNote: ImportNote = {
  text: "Variant Name is ignored without a Family.",
  next: "Add a Family to this row, or clear Variant Name, then import again.",
};

export const familyDeactivatedNote = (name: string): ImportNote => ({
  text: `Family "${name}" was created and then deactivated: none of its rows could be saved.`,
  next: "Fix the rows that failed, then import them again.",
});

export const familyNotRemovedNote = (name: string): ImportNote => ({
  text: `Family "${name}" was created but could not be removed after none of its rows could be saved.`,
  next: "Remove it in the product editor.",
});

export const readOnlyColumnsNote = (text: string): ImportNote => ({
  text,
  next: "Change them where each one is listed, not in this file.",
});

export const packCostAbovePieceCountNote = (n: number): ImportNote => ({
  text: `${n} ${n === 1 ? "product has a cost" : "products have a cost"} above the price per piece.`,
  next: "Check Cost and Units Per Box on those rows, then import again.",
});

// --- customers import rows ---

export const tobaccoExpiredNote = (date: string): ImportNote => ({
  text: `Tobacco licence expired ${date}.`,
  next: "Update the licence expiry on the customer record.",
});

export const consentNotRecordedNote: ImportNote = {
  text: "Consent evidence could not be recorded, so consent is unchanged.",
  next: "Import this row again to record it.",
};

export const commercialNotSavedNote = (reason: string): ImportNote => ({
  text: `Commercial columns not saved (${reason}).`,
  next: "Import this row again to apply them.",
});

export const paymentTermsUnknownNote = (value: string): ImportNote => ({
  text: `Payment Terms "${value}" is not a recognized term, so payment terms were left unset.`,
  next: "Use 0, 15, 30, 45 or 60 in the Payment Terms column, then import this row again.",
});
