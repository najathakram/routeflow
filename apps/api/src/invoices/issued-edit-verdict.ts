import {
  keptDiscounts,
  remainingCapacity,
  roundMoney,
  type ConfirmablePaymentRow,
} from "@routeflow/pricing";
import type { AcceptLineTotal } from "@routeflow/types";
import { headerKeysChanged, invoiceHeaderData, type EditedLine } from "./invoice-edit-plan";
import {
  invoiceEditDecision,
  loadInvoiceEditInputs,
  correctIssuedMatters,
  creditByLineOf,
  cutsOf,
  paymentCountsOf,
  readCorrectIssued,
  type InvoiceEditChange,
} from "./invoice-edit-policy";
import { payOutLinesOf } from "./invoice-edit-figures";
import { issuedConsent } from "./issued-edit-consent";
import type { InvoiceEditConsentBody } from "@routeflow/types";
import type { IssuedRecompute } from "./stored-tax-state";

/**
 * W-1757 (decision 2026-12-08): the ONE judge of "would an issued edit be refused", moved out of
 * `assertEditableUnderLock` (locked-invoice-edit.ts) and never copied. The save calls it under its lock through that
 * wrapper, which throws what this returns; the IF-2p preview calls it on plain reads, so the review shows the save's
 * own refusal before Save. It reads only (the policy loaders), takes no lock, opens no transaction and writes nothing
 * (pinned by `invoice-edit-preview.pins.spec.ts`), and it imports no writer module, so the structural inputs it needs
 * are declared here and `LockedInvoiceForEdit` / `IssuedEditCtx` satisfy them.
 */

/** What the verdict reads of the invoice: the locked read the save holds, or the preview's own plain reads. */
export interface VerdictInvoice {
  invoice: any;
  storedRows: any[];
  payments: Array<{ amount: unknown; status: unknown }>;
  /** SA-1508: the three-state judge of the stored figures (null for an order-linked invoice). */
  recompute?: IssuedRecompute | null;
  isTaxExempt?: boolean;
}

/** What the verdict reads of the request (a subset of the save's `IssuedEditCtx`). */
export interface VerdictEdit {
  /** IF-2c: who may edit, decided once before any read. */
  mayEdit: boolean;
  tenantId?: string | null;
  dto: Parameters<typeof invoiceHeaderData>[0] &
    Parameters<typeof payOutLinesOf>[2] & { acceptLineTotal?: AcceptLineTotal | null };
  issueDate?: Date;
  due: { dueDate: Date | null; depositDueDate: Date | null };
}

export interface IssuedEditVerdict {
  /** The policy's refusal, or null when the save passes this judge. */
  blocked: ReturnType<typeof invoiceEditDecision>["blocked"];
  /** The 409 body of a consent ask (TOTAL_NOT_FROM_LINES): an ask, never a refusal. */
  consentBody: InvoiceEditConsentBody | null;
  /** True when the admin's echoed figures were accepted. */
  consented: boolean;
}

/**
 * IF-2a: per STORED line the save CHANGES, what it writes: a kept line's quantity and its planner subtotal (rounded), and
 * whether its product changed; a line the payload dropped is `{ qty: 0, subtotal: 0 }`. A line the planner marks
 * untouched is left out, so credit already on it never refuses an edit of another line.
 */
export function lineChangesOf(
  storedRows: ReadonlyArray<{ id: string; productId?: string | null }>,
  lines: ReadonlyArray<EditedLine>,
): NonNullable<InvoiceEditChange["lineChanges"]> {
  const out: NonNullable<InvoiceEditChange["lineChanges"]> = {};
  for (const row of storedRows) out[row.id] = { qty: 0, subtotal: 0 };
  const byId = new Map(storedRows.map((r) => [r.id, r]));
  for (const l of lines) {
    const row = l.rowId ? byId.get(l.rowId) : undefined;
    if (!row) continue;
    if (l.untouched) {
      delete out[row.id];
      continue;
    }
    out[row.id] = {
      qty: Number(l.data.qty ?? 0),
      subtotal: roundMoney(Number(l.data.subtotal ?? 0)),
      productChanged: (l.data.productId ?? null) !== (row.productId ?? null),
    };
  }
  return out;
}

/**
 * The policy's decision for an ISSUED edit (a DRAFT is not judged here). `change` says whether the save can move
 * money; the money gates (payments, credits, a total of zero) are judged only then, so a figure-free save (notes, due
 * date, terms) goes through on an invoice with a payment waiting. The policy decides every refusal, in its own order,
 * so the screen's button, the preview and this PATCH never disagree.
 */
export async function issuedEditVerdict(
  db: any,
  locked: VerdictInvoice,
  edit: VerdictEdit,
  change: InvoiceEditChange & { newTax?: number; lines?: ReadonlyArray<EditedLine> | null },
): Promise<IssuedEditVerdict> {
  const { invoice: inv } = locked;
  const admin = edit.mayEdit; // IF-2c: who may edit, decided once before the transaction
  // The loader reads only what a MONEY edit is judged on; an order-linked invoice is refused before it matters.
  const loaded: Partial<Awaited<ReturnType<typeof loadInvoiceEditInputs>>> =
    admin && change.money && !inv.orderId
      ? await loadInvoiceEditInputs(
          db,
          {
            id: inv.id,
            customerId: inv.customerId,
            orderId: inv.orderId,
            feeForPaymentId: inv.feeForPaymentId,
            items: locked.storedRows,
          },
          { payments: locked.payments },
        )
      : {};
  // W-3415: with no pay-out line left it is an ordinary invoice, and that one can't go below the payment
  const lines = change.lines && [...change.lines];
  if (loaded.payments && lines && !payOutLinesOf(locked.storedRows, lines, edit.dto).length)
    loaded.payments = paymentCountsOf(locked.payments);
  // IF-2a: the switch is read through the same db handle, only where it can change the decision; this read decides.
  // The per-line credit is read only when there is credit to judge.
  const correctIssued =
    admin &&
    !inv.orderId &&
    correctIssuedMatters(String(inv.status), loaded) &&
    (await readCorrectIssued(db, edit.tenantId));
  const perLine =
    correctIssued && loaded.creditAgainst
      ? await creditByLineOf(
          db,
          inv.id,
          locked.storedRows.map((r) => r.id),
        )
      : {};
  // A2-N1 rule 6: a money edit of an invoice whose stored figures its lines do not explain needs the admin's consent.
  const consent =
    admin && change.money && !inv.orderId && change.newTotal !== undefined
      ? issuedConsent({
          recompute: locked.recompute,
          invoice: inv,
          storedRows: locked.storedRows,
          written: { total: change.newTotal, tax: change.newTax, lines: change.lines },
          accept: edit.dto.acceptLineTotal,
        })
      : { body: null, consented: false };
  const keys = headerKeysChanged(invoiceHeaderData(edit.dto, edit.due, edit.issueDate), inv);
  const lineChanges =
    correctIssued && change.lines ? lineChangesOf(locked.storedRows, change.lines) : null;
  const was = roundMoney(Number(inv.total));
  const total = roundMoney(change.newTotal ?? was);
  // W-3647: at the same total, confirming also counts the discounts the lines keep (`mayHold`)
  const rows = change.lines?.map((l) => l.data) ?? locked.storedRows;
  const kept = total === was ? keptDiscounts(rows, locked) : 0;
  const { blocked } = invoiceEditDecision(
    {
      admin,
      status: String(inv.status),
      orderId: inv.orderId,
      ...loaded,
      ...perLine,
      totalNotFromLines: !!consent.body,
      correctIssued,
    },
    {
      ...change,
      ...(lineChanges && { lineChanges: cutsOf(locked.storedRows, lineChanges) }),
      lowersTotal: total < was,
      belowLivePayments:
        remainingCapacity(total + kept, locked.payments as ConfirmablePaymentRow[]) < 0,
      issueDateChanged: keys.includes("issueDate"),
      depositChanged: keys.includes("depositPercent") || keys.includes("depositDueDate"),
    },
  );
  return { blocked, consentBody: consent.body, consented: consent.consented };
}
