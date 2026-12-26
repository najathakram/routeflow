import { BadRequestException, ConflictException } from "@nestjs/common";
import { OrderStatus } from "@prisma/client";
import { unitLineCount, withinStaffOverrideTolerance } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  CORRECT_IDENTITY_MESSAGE,
  CORRECT_WITH_RETURN_MESSAGE,
  OPERATOR_BELOW_MESSAGE,
  OPERATOR_NOTE,
  OPERATOR_REMOVED_MESSAGE,
  lockedCopy,
  statusCopy,
} from "./delivered-line-copy";
import type { LineEditDecision } from "./delivered-line-edit-mode";
import { orderEditMode } from "./order-edit-restrictions";

/**
 * B1234 (owner ruling 2026-10-03, D-O2-a / SA-648, "T3 lock delivered lines"): on a PARTIALLY_DELIVERED
 * order the office has exactly three actions (schedule the rest, invoice what was delivered, close the rest
 * as short). A line that has been delivered is LOCKED: nobody, through any entry point, may change its
 * quantity, price or unit, substitute it, strike it off or delete it. Full edit was refused because of the
 * stock and invoice risk of rewriting a line the goods already left on.
 *
 * ONE predicate, ONE guard. Every writer of an EXISTING order line on such an order goes through
 * `assertDeliveredLinesUntouched` (orders.delivered-line-lock.writer-pin.spec.ts pins the closed list of
 * writers). `updateOrderItems` runs it twice, on the pre-tx read (before any side effect) and on the
 * Order-locked read (the authoritative lines), so a delivery that landed while the edit waited on the lock
 * is judged too.
 *
 * Scope, exactly: the full change lock is ONLY `PARTIALLY_DELIVERED`. DELIVERED, OUT_FOR_DELIVERY and the earlier
 * statuses keep their existing edit rules, with one exception (SA-1101 §2.7, verification F): REMOVING a delivered
 * line (strike-off, delete, substitution) is refused on every status. Allowed on a delivered line: a note, an override reason with no
 * price change, a rename of an unlisted line (none of them quantity, price or unit). Allowed on the order:
 * every edit of an UNDELIVERED line, and a brand-new line. Pure: no Prisma, no Nest beyond the 409.
 */

export const DELIVERED_LOCK_STATUSES: readonly OrderStatus[] = [OrderStatus.PARTIALLY_DELIVERED];

export const DELIVERED_LINE_LOCKED_MESSAGE =
  "A delivered line can't be changed or removed. The lines that haven't been delivered can still be edited.";

/** The line columns the guard reads (the locked read `heldLinesOf` selects every one). */
export interface DeliveredLockLine {
  id: string;
  productId?: string | null;
  qty?: unknown;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: unknown;
  unitLabel?: string | null;
  unitPrice?: unknown;
  deliveredQty?: unknown;
}

/** The slice of one payload entry the guard reads (the DTO's `UpdateOrderItemDto`). */
export interface DeliveredLockEntry {
  id?: string;
  orderItemId?: string;
  action?: "CANCEL" | "DELETE" | "UPDATE";
  productId?: string;
  substituteProductId?: string;
  unitLabel?: string | null;
  qty?: number;
  /** SA-1533 (s): 0 with a take-off; W-2172: without one, "never left us" on a stamped-then-cut line (or its undo). */
  deliveredTo?: number;
  /** W-2172: "the customer has them" (true) on a stamped-then-cut line, and its undo (false). */
  customerHas?: boolean;
  /** W-2172: the required note of either answer. */
  deliveredReason?: string | null;
  /** SA-1546 M2: an admin's opt-in to apply the server's delivered correction to a quantity, box or piece change (true only). */
  correctDelivered?: true;
  /** IF-1S PR 2: the "kept" answer on an invoice-led sale (true only): billed less, nothing came back. */
  billOnly?: true;
  boxes?: number;
  pieces?: number;
  unitPrice?: number;
  name?: string;
  notes?: string;
  overrideReason?: string | null;
}

/**
 * SA-1506 PR-1a: the per-line decisions of `deliveredLineEditMode` (delivered-line-facts.ts), by line id. An empty map is
 * the pre-SA-1506 behaviour (no CORRECT line, every refusal in today's words), which every caller without the order-level
 * facts keeps.
 */
export type DeliveredModes = ReadonlyMap<string, LineEditDecision>;
const NO_MODES: DeliveredModes = new Map();
const EDIT: LineEditDecision = { mode: "EDIT" };

/** True when the order status is one the delivered-line lock applies to. */
export const deliveredLockApplies = (status: string | null | undefined): boolean =>
  DELIVERED_LOCK_STATUSES.includes(status as OrderStatus);

/** The one predicate for "this line has been delivered": any delivered quantity at all. */
export const isDeliveredLine = (line: { deliveredQty?: unknown }): boolean =>
  Number(line.deliveredQty ?? 0) > 0;

const QTY_EPS = 0.0005;

/**
 * Does this payload entry change the line's quantity, price or unit, substitute it, or remove it?
 * An entry that restates the stored values (the web page sends `qty` along with a note edit) is not a change.
 */
export function entryTouchesLine(entry: DeliveredLockEntry, held: DeliveredLockLine): boolean {
  if (entry.action === "CANCEL" || entry.action === "DELETE") return true;
  if (isStampedAnswer(entry)) return true;
  if (entry.substituteProductId != null) return true;
  if (entry.productId != null && entry.productId !== (held.productId ?? null)) return true;
  // `unitLabel: null` (clearing a unit) is not read as a change here: it is refused later, whatever the line's
  // status, by SA-474 (`assertNoPackRedenomination`, unit-line-edit.ts), before the binding check runs.
  if (entry.unitLabel != null && entry.unitLabel !== (held.unitLabel ?? null)) return true;
  // The half-cent band is pricing's (no-override-band-tokens.spec.ts): the money columns are 2 dp.
  if (
    entry.unitPrice != null &&
    !withinStaffOverrideTolerance(Number(entry.unitPrice), Number(held.unitPrice ?? 0))
  )
    return true;
  return entryChangesQuantity(entry, held);
}

/**
 * SA-1546 M3: does the entry AS SENT change the line's quantity, box split or piece count? Judged on the request against
 * the held line, never on the row after the write (a legacy non-canonical split is rewritten by the write loop, so the after
 * row can differ from the held one although the entry said nothing about quantity). A price, a note, a restated quantity: no.
 */
export function entryChangesQuantity(entry: DeliveredLockEntry, held: DeliveredLockLine): boolean {
  const splitEntered = (entry.boxes ?? 0) > 0 || (entry.pieces ?? 0) > 0;
  if (splitEntered) {
    return (entry.boxes ?? 0) !== (held.boxes ?? 0) || (entry.pieces ?? 0) !== (held.pieces ?? 0);
  }
  if (entry.qty != null) {
    // W-2956: 0 on a line that holds pieces takes it off; "0 Cases + 8 pcs" has 0 boxes and is not at 0.
    if (entry.qty === 0 && Number(held.qty) > 0) return true;
    // A unit-aware line stores its COUNT in `boxes` (units_v1); every other line's quantity is `qty`.
    const stored = held.unitLabel != null ? Number(held.boxes ?? 0) : Number(held.qty ?? 0);
    return Math.abs(entry.qty - stored) > QTY_EPS;
  }
  return false;
}

/** W-2915: with a return, an unmarked quantity or another unit or product, staff save plain, as before they could correct. */
export function plainForUnmarkedStaff(
  modes: Map<string, LineEditDecision>,
  held: readonly DeliveredLockLine[],
  dto: { items?: readonly DeliveredLockEntry[]; inlineReturn?: unknown },
  role: string | undefined,
): Map<string, LineEditDecision> {
  if (role !== "OPERATOR") return modes;
  // in place: the decider keeps its facts keyed on this very map (`factsOfModes`)
  const out = modes;
  for (const entry of dto.items ?? []) {
    const id = entry.id ?? entry.orderItemId;
    const line = held.find((l) => l.id === id);
    if (!line || isStampedAnswer(entry)) continue;
    const unmarked =
      entry.correctDelivered !== true && entry.billOnly !== true && !entryRemovesLine(entry);
    const otherItem =
      entry.substituteProductId != null ||
      (entry.unitLabel ? entry.unitLabel !== (line.unitLabel ?? null) : false) ||
      (entry.productId != null && entry.productId !== (line.productId ?? null));
    if (dto.inlineReturn != null || otherItem || (unmarked && entryChangesQuantity(entry, line)))
      out.delete(line.id);
  }
  return out;
}

/**
 * The B1234 guard. Throws 409 LINE_ALREADY_DELIVERED, before any write, when `order.status` is
 * PARTIALLY_DELIVERED and the edit would touch a delivered line in `held`:
 *  - a per-line (merge) payload naming a delivered line with a quantity / price / unit change, a
 *    substitution, a CANCEL or a DELETE;
 *  - a replace (replace-all, or a driver / buyer full-list save), which deletes every line and re-creates
 *    them, whenever the order holds any delivered line (fail closed: the delete itself is the removal).
 * Any other status returns at once. `held` is the order's CURRENT lines (the locked read inside the tx).
 */
export function assertDeliveredLinesUntouched(
  order: { status: string },
  held: readonly DeliveredLockLine[],
  dto: { items?: readonly DeliveredLockEntry[]; replaceAll?: boolean; inlineReturn?: unknown },
  user: { role?: string } | undefined,
  isDiffPayload: boolean,
  modes: DeliveredModes = NO_MODES,
  /** IF-1S PR 2: the sale is invoice-led (the facts' own `invoiceLed`); only then is a `billOnly` entry honoured. */
  invoiceLed = false,
): void {
  const delivered = held.filter(isDeliveredLine);
  if (delivered.length === 0) return;

  const mode = orderEditMode(user?.role, dto.replaceAll, isDiffPayload);
  const deliveredById = new Map(delivered.map((l) => [l.id, l]));
  const decisionOf = (id: string): LineEditDecision => modes.get(id) ?? EDIT;
  const isCorrect = (id: string) => decisionOf(id).mode === "CORRECT";
  const keptOk = (id: string, entry: DeliveredLockEntry) =>
    billOnlyHonoured(entry, decisionOf(id), invoiceLed);
  if (mode.kind === "merge") {
    // SA-1506: an admin's CORRECT line is judged by the correction's own rules, on every status (the lock below skips it).
    for (const entry of dto.items ?? []) {
      const id = entry.id ?? entry.orderItemId;
      const line = id ? deliveredById.get(id) : undefined;
      if (isStampedAnswer(entry))
        assertStampedEntry(entry, line, line ? decisionOf(line.id) : EDIT);
      if (line && isCorrect(line.id)) assertCorrectEntry(entry, line, dto, keptOk(line.id, entry));
    }
  }
  if (!deliveredLockApplies(order.status)) {
    // SA-1101 §2.7 (verification F): off a PARTIALLY_DELIVERED order only the full change lock stays off. Taking a
    // delivered line away is refused on every status; goods come back through a return. Replace mode keeps
    // SA-763r's carry (a replace never removes a delivered line, it re-creates it).
    if (mode.kind === "merge") {
      for (const entry of dto.items ?? []) {
        const id = entry.id ?? entry.orderItemId;
        if (
          id &&
          deliveredById.has(id) &&
          !isCorrect(id) &&
          !keptOk(id, entry) &&
          entryRemovesLine(entry)
        )
          throw deliveredLineRemoved(decisionOf(id));
      }
    }
    return;
  }
  if (mode.kind === "replace") throw deliveredLineLocked(EDIT);

  for (const entry of dto.items ?? []) {
    const id = entry.id ?? entry.orderItemId;
    const line = id ? deliveredById.get(id) : undefined;
    if (line && !isCorrect(line.id) && !keptOk(line.id, entry) && entryTouchesLine(entry, line))
      throw deliveredLineLocked(decisionOf(line.id));
  }
}

/**
 * IF-1S PR 2: is this entry's "kept" mark honoured? Only on an invoice-led sale, only where the decider lets the caller
 * correct the line (CORRECT) or bill it only (BILL_ONLY), and never on a substitution. Anywhere else the mark is dropped by
 * `reduceDeliveredLineEntries` and the entry gets master's answer.
 */
export function billOnlyHonoured(
  entry: DeliveredLockEntry,
  decision: LineEditDecision | undefined,
  invoiceLed: boolean,
): boolean {
  return (
    invoiceLed &&
    entry.billOnly === true &&
    entry.substituteProductId == null &&
    (decision?.mode === "CORRECT" || decision?.mode === "BILL_ONLY")
  );
}

/** IF-1S PR 2: "kept" and "came back" on one entry, or "kept" on a substitution, is a 400 before any read or write. */
export function assertBillOnlyShape(items: ReadonlyArray<DeliveredLockEntry> | undefined): void {
  for (const entry of items ?? []) {
    if (entry.billOnly == null) continue;
    if (
      entry.billOnly !== true ||
      entry.correctDelivered != null ||
      entry.deliveredTo != null ||
      entry.substituteProductId != null
    )
      throw new BadRequestException(
        "A line is either kept by the customer or came back, not both, and a kept line keeps its product.",
      );
  }
}

const DELIVERY_FIGURE_MISSING_MESSAGE =
  "This line has no delivered quantity on record. Set what was delivered before changing it.";

/**
 * IF-1S PR 2 (R-680 N3): on an invoice-led DELIVERED order, a quantity change or take-off of a line with no delivered
 * figure is refused with the existing code ORDER_DELIVERY_QUANTITIES_MISSING (409, before any write). The decider answers
 * EDIT for such a line (it is not a live delivered line), so the refusal lives here, on the EDIT path: otherwise the
 * booked floor reads the legacy {q, d0} as {q, q} and a cut silently restocks (the B1063 shape). Pure.
 */
export function assertDeliveredFiguresKnown(
  status: string,
  held: ReadonlyArray<DeliveredLockLine & { status?: unknown }>,
  items: ReadonlyArray<DeliveredLockEntry> | undefined,
): void {
  if (touchesFigurelessLine(status, held, items))
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_DELIVERY_QUANTITIES_MISSING,
      message: DELIVERY_FIGURE_MISSING_MESSAGE,
    });
}

/** True when the edit changes the quantity of, or takes off, a live line with no delivered figure on a DELIVERED order. */
export function touchesFigurelessLine(
  status: string,
  held: ReadonlyArray<DeliveredLockLine & { status?: unknown }>,
  items: ReadonlyArray<DeliveredLockEntry> | undefined,
): boolean {
  if (status !== OrderStatus.DELIVERED) return false;
  const byId = new Map(held.map((l) => [l.id, l]));
  return (items ?? []).some((entry) => {
    const id = entry.id ?? entry.orderItemId;
    const line = id ? byId.get(id) : undefined;
    if (!line || line.status === "CANCELLED" || isDeliveredLine(line)) return false;
    return entryRemovesLine(entry) || entryChangesQuantity(entry, line);
  });
}

/** CORRECT restates quantity, box split and price, or takes the line off. It never changes what the line IS. */
function assertCorrectEntry(
  entry: DeliveredLockEntry,
  held: DeliveredLockLine,
  dto: { inlineReturn?: unknown },
  /** IF-1S PR 2: the entry's "kept" mark is honoured (`billOnlyHonoured`): a cut or take-off that bills less. */
  kept = false,
): void {
  const unitChange =
    typeof entry.unitLabel === "string" &&
    entry.unitLabel.trim() !== "" &&
    entry.unitLabel !== (held.unitLabel ?? null);
  const productChange = entry.productId != null && entry.productId !== (held.productId ?? null);
  if (entry.substituteProductId != null || productChange || unitChange)
    throw conflict(CORRECT_IDENTITY_MESSAGE);
  // SA-1533 (s): a take-off is a correction only when it says so (`deliveredTo: 0`); a bare DELETE / CANCEL (the mobile
  // screen, old builds) keeps master's removal 409, so a phone cannot restock a delivered line by trashing it.
  // IF-1S PR 2: "kept" (`billOnly`) is the other explicit answer: the line stays, billed less.
  if (entryRemovesLine(entry) && entry.deliveredTo !== 0 && !kept) throw deliveredLineRemoved(EDIT);
  // SA-1546 M2: a quantity, box or piece change is a correction only when it says so (`correctDelivered: true`, the admin's
  // confirm on the web). Without it the answer is master's lock 409, so mobile and old builds never restate a delivered line.
  if (
    !entryRemovesLine(entry) &&
    entry.correctDelivered !== true &&
    !kept &&
    entryChangesQuantity(entry, held)
  )
    throw deliveredLineLocked(EDIT);
  // A return and a correction read the order's stock differently: one save does one of them (SA-1506 C2).
  if (dto.inlineReturn != null && entryTouchesLine(entry, held))
    throw conflict(CORRECT_WITH_RETURN_MESSAGE);
}

const DELIVERED_TO_SHAPE_MESSAGE = "Delivered can only be set to 0, when taking a line off.";
const STAMPED_ALONE_MESSAGE = "Answer this line on its own, without a new quantity, price or unit.";
const STAMPED_REASON_MESSAGE = "Say why in a short note.";
export const STAMPED_NO_FIGURE_MESSAGE = "This line has no delivered quantity on record.";
export const STAMPED_COUNTED_MESSAGE = "This line's delivery was counted, so it can't be set here.";
export const STAMPED_BELOW_MESSAGE = "Delivered can't be less than the quantity.";
export const STAMPED_NOT_STAMPED_MESSAGE = "This line has nothing delivered above its quantity.";

/** W-2172: an entry that answers a stamped-then-cut line: "never left us" (`deliveredTo` with no take-off) or "customer has them". */
export const isStampedAnswer = (entry: DeliveredLockEntry): boolean =>
  entry.customerHas != null || (entry.deliveredTo != null && !entryRemovesLine(entry));

function pickStampedAnswer(entry: DeliveredLockEntry): DeliveredLockEntry {
  const { id, orderItemId, deliveredTo, customerHas, deliveredReason } = entry;
  return { id, orderItemId, deliveredTo, customerHas, deliveredReason };
}

/**
 * W-2172: the whole edit is stamped-line answers and nothing else. Such an edit moves no money, so it restates no invoice
 * and settles no credit (R-3402): the decision says no invoice, payment or credit row changes.
 */
export function isStampedAnswerOnly(dto: {
  items?: ReadonlyArray<DeliveredLockEntry>;
  orderNotes?: unknown;
  shippingFee?: unknown;
  appliedCreditNotes?: unknown;
  invoiceUpdate?: unknown;
  inlineReturn?: unknown;
  replaceAll?: unknown;
}): boolean {
  return (
    (dto.items?.length ?? 0) > 0 &&
    dto.items!.every(isStampedAnswer) &&
    dto.orderNotes == null &&
    dto.shippingFee == null &&
    dto.appliedCreditNotes == null &&
    dto.invoiceUpdate == null &&
    dto.inlineReturn == null &&
    dto.replaceAll !== true
  );
}

/**
 * SA-1533 (s) + W-2172: `deliveredTo` is 0 with a take-off; without one it answers a stamped line, alone on its entry and with
 * a note; `customerHas` is the other answer, same rules. Anything else is a 400 before any read or write.
 */
export function assertDeliveredToShape(items: ReadonlyArray<DeliveredLockEntry> | undefined): void {
  for (const entry of items ?? []) {
    if (entry.deliveredTo == null && entry.customerHas == null) continue;
    if (entry.action === "CANCEL" || entry.action === "DELETE") {
      if (entry.customerHas != null || entry.deliveredTo !== 0)
        throw new BadRequestException(DELIVERED_TO_SHAPE_MESSAGE);
      continue;
    }
    const alone =
      !(entry.deliveredTo != null && entry.customerHas != null) &&
      entry.substituteProductId == null &&
      entry.qty == null &&
      entry.boxes == null &&
      entry.pieces == null &&
      entry.unitPrice == null &&
      entry.unitLabel == null &&
      entry.productId == null;
    if (!alone) throw new BadRequestException(STAMPED_ALONE_MESSAGE);
    if (typeof entry.deliveredReason !== "string" || entry.deliveredReason.trim() === "")
      throw new BadRequestException(STAMPED_REASON_MESSAGE);
  }
}

/**
 * W-2172: the judgement of one stamped-line answer on the locked line (pure; `line` is undefined when the line holds nothing
 * delivered). Only a CORRECT line takes it; "never left" needs a no-evidence line and a figure between the quantity and the
 * stamp (a figure above the stamp is an undo, judged against its audit row in the transaction); "customer has them" needs a
 * figure above the quantity to confirm, and its undo needs the office row that answer wrote.
 */
function assertStampedEntry(
  entry: DeliveredLockEntry,
  line: DeliveredLockLine | undefined,
  decision: LineEditDecision,
): void {
  if (!line) throw conflict(STAMPED_NO_FIGURE_MESSAGE);
  if (decision.mode !== "CORRECT") throw deliveredLineLocked(decision);
  const qty = Number(line.qty ?? 0);
  const column = Number(line.deliveredQty ?? 0);
  if (entry.customerHas === false) {
    if (decision.basis !== "OFFICE") throw conflict(STAMPED_NOT_STAMPED_MESSAGE);
    return;
  }
  if (entry.customerHas === true) {
    if (decision.basis === "OFFICE") return; // already counted: a second click is a no-op
    if (decision.basis !== "NONE") throw conflict(STAMPED_COUNTED_MESSAGE);
    if (column <= qty + QTY_EPS) throw conflict(STAMPED_NOT_STAMPED_MESSAGE);
    return;
  }
  if (decision.basis !== "NONE") throw conflict(STAMPED_COUNTED_MESSAGE);
  if ((entry.deliveredTo ?? 0) < qty - QTY_EPS) throw conflict(STAMPED_BELOW_MESSAGE);
}

const conflict = (message: string) =>
  new ConflictException({ code: API_ERROR_CODES.LINE_ALREADY_DELIVERED, message });

/**
 * The words of one refusal. An OPERATOR who could be told an admin can correct this line gets the admin sentence; a
 * line locked for a named reason (never ROLE, never UNIT, which keep today's words) says that reason's copy; otherwise
 * today's text stands.
 */
function refusalWords(decision: LineEditDecision, today: string, operator: string): string {
  if (decision.mode !== "LOCKED") return today;
  if (decision.reason === "ROLE") return decision.operatorNote ? operator : today;
  if (decision.reason === "UNIT") return today;
  if (decision.reason === "STATUS") return statusCopy(decision.status);
  return lockedCopy(decision.reason, { invoiceNumber: decision.invoiceNumber });
}

/**
 * The fields a payload entry for a delivered line may carry once the guard has let it through: the line's
 * identity, a note, an override reason and (for an unlisted line) a rename. Nothing else.
 */
const DELIVERED_LINE_ALLOWED_FIELDS = [
  "id",
  "orderItemId",
  "action",
  "name",
  "notes",
  "overrideReason",
] as const;

/** A line sold by a named unit: it stores pieces, and an entry for it counts the unit. */
const isUnitLine = (held: DeliveredLockLine): boolean => (held.unitLabel ?? "").trim() !== "";

/** A CORRECT entry keeps its real changes; a price or unit label equal to the held line's is dropped (same entry if none). */
/**
 * SA-1536 (ad): the write loop reaches an existing line's price only through a quantity, a box split, a note or a reason;
 * a bare `{ id, unitPrice }` is silently dropped (the web always sends the quantity along). A price-only entry on a
 * CORRECT line therefore carries the line's own quantity, so the price is applied, never accepted and ignored.
 * W-2816: an entry's `qty` on a unit line COUNTS the unit, and the line stores pieces, so it carries the count (3 Cases,
 * never 36). "0 Cases + 8 pcs" has no count: it carries its own split back, and the unit writer keeps it (`keptLooseSplit`).
 */
function withHeldQtyWhenPriceOnly<T extends DeliveredLockEntry>(
  entry: T,
  held: DeliveredLockLine,
): T {
  const priceOnly =
    entry.unitPrice != null &&
    entry.qty === undefined &&
    entry.boxes == null &&
    entry.pieces == null;
  const removes = entry.action === "CANCEL" || entry.action === "DELETE";
  if (!priceOnly || removes || held.qty == null) return entry;
  if (!isUnitLine(held)) return { ...entry, qty: Number(held.qty) };
  const count = unitLineCount(held);
  if (count == null) return { ...entry, boxes: held.boxes ?? 0, pieces: held.pieces ?? 0 };
  return { ...entry, qty: count };
}

function withoutUnchangedPriceAndUnit<T extends DeliveredLockEntry>(
  entry: T,
  held: DeliveredLockLine,
): T {
  const samePrice =
    entry.unitPrice != null &&
    withinStaffOverrideTolerance(Number(entry.unitPrice), Number(held.unitPrice ?? 0));
  // IF-1S PR 6: a unit line keeps its restated label: the unit writer needs it (UNIT_AWARE_LINE otherwise), and it
  // can never reprice (the held unit keeps its own snapshot, `resolveLineUnits` rule 2).
  const sameUnit =
    !isUnitLine(held) && entry.unitLabel != null && entry.unitLabel === (held.unitLabel ?? null);
  if (!samePrice && !sameUnit) return entry;
  const out = { ...entry } as Record<string, unknown>;
  if (samePrice) delete out.unitPrice;
  if (sameUnit) delete out.unitLabel;
  return out as T;
}

/**
 * B1234 (binding stage). The guard lets through an entry that RESTATES a delivered line (the web page sends
 * `qty`, the box split and `unitPrice` along with every note edit). Letting the restated fields reach the write
 * loop would still reprice the line: `rescaleBogoFreeUnits` reads the LIVE promotions, a box split without a
 * snapshot is re-derived from the LIVE product, a unit line is re-priced from the live ladder. So, on a
 * delivered-lock order, an entry that names a delivered line is reduced to the fields above before any write; it
 * then takes the notes-only path (or, carrying none of them, writes nothing). Returns the same array when
 * nothing applies. Call it AFTER `assertDeliveredLinesUntouched` on the locked lines (a refusal never reaches it).
 */
export function reduceDeliveredLineEntries<T extends DeliveredLockEntry>(
  order: { status: string },
  held: readonly DeliveredLockLine[],
  items: T[] | undefined,
  modes: DeliveredModes = NO_MODES,
  /** IF-1S PR 2: the sale is invoice-led (see `assertDeliveredLinesUntouched`). */
  invoiceLed = false,
): T[] | undefined {
  if (!items) return items;
  const kept = keptEntries(held, items, modes, invoiceLed);
  const out = reduceRestatedEntries(order, held, kept, modes);
  return out === kept && kept === items ? items : out;
}

/**
 * IF-1S PR 2: an honoured "kept" take-off becomes a cut to 0 that leaves the line live with its delivered figure (booked
 * stays `max(0, delivered)`, the restatement drops the 0 line from the invoice); an unhonoured mark is dropped, so the entry
 * gets master's answer. The same array when no entry carries the mark.
 */
function keptEntries<T extends DeliveredLockEntry>(
  held: readonly DeliveredLockLine[],
  items: T[],
  modes: DeliveredModes,
  invoiceLed: boolean,
): T[] {
  if (!items.some((e) => e.billOnly != null)) return items;
  const deliveredLines = new Map(held.filter(isDeliveredLine).map((l) => [l.id, l]));
  return items.map((entry) => {
    if (entry.billOnly == null) return entry;
    const id = entry.id ?? entry.orderItemId;
    const { billOnly: _mark, ...rest } = entry;
    if (!id || !deliveredLines.has(id) || !billOnlyHonoured(entry, modes.get(id), invoiceLed))
      return rest as T;
    if (!entryRemovesLine(entry)) return entry;
    const { action: _a, deliveredTo: _d, boxes: _b, pieces: _p, ...cut } = entry;
    return { ...cut, qty: 0, billOnly: true } as T;
  });
}

function reduceRestatedEntries<T extends DeliveredLockEntry>(
  order: { status: string },
  held: readonly DeliveredLockLine[],
  items: T[],
  modes: DeliveredModes,
): T[] {
  const pd = deliveredLockApplies(order.status); // the full change lock: every delivered line is cut
  // A2 M8: on CONFIRMED and PARTIALLY_DELIVERED the strip is keyed per LIVE delivered line, for every role: an entry that
  // restates it (no real change) is cut, so it never reprices from live promotions or restates a sent invoice.
  const perLine = pd || order.status === OrderStatus.CONFIRMED;
  const deliveredLines = new Map(held.filter(isDeliveredLine).map((l) => [l.id, l]));
  const isCorrect = (id: string) => modes.get(id)?.mode === "CORRECT";
  if (deliveredLines.size === 0) return items;
  if (!perLine && ![...deliveredLines.keys()].some(isCorrect)) return items;
  const out = items.map((entry) => {
    const id = entry.id ?? entry.orderItemId;
    const line = id ? deliveredLines.get(id) : undefined;
    if (!id || !line) return entry;
    if (isCorrect(id)) {
      // B8: an admin's DELETE of a delivered line is a take-off (CANCEL): the row is kept, never removed.
      if (entry.action === "DELETE")
        return withoutUnchangedPriceAndUnit({ ...entry, action: "CANCEL" } as T, line);
      // B7: a real change reaches the write loop; a restated entry is cut to its note / reason below.
      // SA-1514 A3 LOW 9 (A1 B10): a price the entry only restates is dropped on EVERY CORRECT entry, so it never
      // reprices a sent invoice from a stale price. A restated unit is dropped too, except on a unit line (IF-1S PR 6):
      // its writer needs the label, and the held unit keeps its own snapshot, so it never reprices.
      // W-2172: a stamped-line answer keeps only its own fields (`applyCorrections` reads them), nothing the write loop reprices.
      if (isStampedAnswer(entry)) return pickStampedAnswer(entry) as T;
      if (entryTouchesLine(entry, line))
        return withHeldQtyWhenPriceOnly(withoutUnchangedPriceAndUnit(entry, line), line);
    } else if (entry.billOnly === true) {
      return withoutUnchangedPriceAndUnit(entry, line); // IF-1S PR 2: an honoured "kept" cut on a BILL_ONLY line
    } else if (!pd && !(perLine && isLiveDeliveredLine(line) && !entryTouchesLine(entry, line))) {
      return entry;
    }
    const reduced: Record<string, unknown> = {};
    for (const key of DELIVERED_LINE_ALLOWED_FIELDS) {
      if (entry[key] !== undefined) reduced[key] = entry[key];
    }
    return reduced as T;
  });
  return out.every((e, i) => e === items[i]) ? items : out; // the same array when nothing was cut
}

/** A per-line entry that takes a line away: a strike-off, a delete or a substitution (SA-1101 §2.7). */
const entryRemovesLine = (entry: DeliveredLockEntry): boolean =>
  entry.action === "CANCEL" || entry.action === "DELETE" || entry.substituteProductId != null;

export const DELIVERED_LINE_REMOVED_MESSAGE =
  "This line was delivered, so it can't be removed. To take goods back, record a return.";

function deliveredLineRemoved(decision: LineEditDecision): ConflictException {
  return conflict(refusalWords(decision, DELIVERED_LINE_REMOVED_MESSAGE, OPERATOR_REMOVED_MESSAGE));
}

function deliveredLineLocked(decision: LineEditDecision): ConflictException {
  return conflict(
    refusalWords(
      decision,
      DELIVERED_LINE_LOCKED_MESSAGE,
      `${DELIVERED_LINE_LOCKED_MESSAGE} ${OPERATOR_NOTE}`,
    ),
  );
}

export const DELIVERED_LINE_BELOW_MESSAGE =
  "This line's quantity can't be less than what was delivered. To take goods back, record a return.";

/**
 * SA-1149 (W-946r, SA-992 D2): the quantity floor. A write of an existing line's quantity may not land below what was
 * delivered, on any status. It refuses ONLY when the next qty is below BOTH the delivered qty and the line's held qty: a
 * note edit that restates an over-delivered line ({q2,d4} sent as 2) is not a cut. Pure: pass the FINAL stored qty in the
 * line's own unit (after `normalizeBoxesPieces`), so a box split or a unit line is judged on what is stored, never on
 * `item.qty`. Throws 409.
 */
export function assertQtyNotBelowDelivered(
  deliveredQty: unknown,
  heldQty: unknown,
  nextQty: unknown,
  decision: LineEditDecision = EDIT,
  /** IF-1S PR 2: the entry carries an honoured "kept" mark (`reduceDeliveredLineEntries` drops any other). */
  kept = false,
): void {
  const delivered = Number(deliveredQty ?? 0);
  if (!(delivered > 0)) return;
  if (decision.mode === "CORRECT") return; // SA-1506: an admin's correction may cut below what was delivered
  if (kept && decision.mode === "BILL_ONLY") return; // IF-1S PR 2: billed less, nothing came back
  const next = Number(nextQty);
  if (next < delivered - QTY_EPS && next < Number(heldQty ?? 0) - QTY_EPS) {
    throw conflict(refusalWords(decision, DELIVERED_LINE_BELOW_MESSAGE, OPERATOR_BELOW_MESSAGE));
  }
}

/**
 * SA-1149 (round 2): an order holding a live delivered line is never a merge target and never a merge loser (a merge
 * folds by replace and deletes the loser's lines, so the delivered stamp would be lost, B1167). One fragment, read by
 * every `forMerge` search and by both branches of `mergeEligibleWhere`; `isLiveDeliveredLine` is its JS twin (a unit row
 * checks the two agree). Spread only inside a where that has no other `lineItems` key; otherwise use an `AND` (it shares the `lineItems` key with the unit-aware guard).
 */
export const ORDER_HAS_NO_LIVE_DELIVERED_LINE = {
  lineItems: { none: { deliveredQty: { gt: 0 }, status: { not: "CANCELLED" } } },
} as const;

/** The JS twin of `ORDER_HAS_NO_LIVE_DELIVERED_LINE`: a line that is not CANCELLED and has delivered something. */
export function isLiveDeliveredLine(line: { status?: unknown; deliveredQty?: unknown }): boolean {
  return line.status !== "CANCELLED" && Number(line.deliveredQty ?? 0) > 0;
}

/** True when any HELD line is a live delivered line: the third input of `resyncsInPlace` and the buyer window's second. */
export const holdsLiveDeliveredLine = (
  lines: ReadonlyArray<{ status?: unknown; deliveredQty?: unknown }> | undefined,
): boolean => (lines ?? []).some(isLiveDeliveredLine);
