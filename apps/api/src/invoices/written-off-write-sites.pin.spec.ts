/**
 * W-1797 test 17: every InvoicePayment write site and every Invoice status write is TAGGED, per file. A new or moved
 * site changes a count and fails here, so a writer that could un-pay (or restate) a WRITTEN_OFF invoice cannot arrive
 * unseen. Reads the production sources (spec and testing files excluded). Tags:
 *   guarded:<assert>  refused on a WRITTEN_OFF invoice by that assert (written-off-rule.ts or the primitive's door)
 *   adds-money        only adds a payment; an invoice that is not payable is refused (INVOICE_NOT_PAYABLE)
 *   exempt:<why>      outside the rule, with the reason
 */
import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";

const SRC = join(__dirname, "..");
const PAYMENT_WRITE =
  /\.invoicePayment\s*\.\s*(create|createMany|upsert|update|updateMany|delete|deleteMany)\s*\(/g;
const INVOICE_WRITE = /\.invoice\s*\.\s*(update|updateMany|upsert)\s*\(/g;

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "testing") sources(p, out);
    } else if (/\.ts$/.test(e.name) && !/\.(spec|test|d)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Counts of payment writes and of invoice writes whose call body names `status`, per file. */
function scan() {
  const found: Record<string, { pay: number; invStatus: number }> = {};
  for (const file of sources(SRC)) {
    const text = readFileSync(file, "utf8");
    const pay = [...text.matchAll(PAYMENT_WRITE)].length;
    let invStatus = 0;
    for (const m of text.matchAll(INVOICE_WRITE)) {
      const body = text.slice(m.index!, m.index! + 500);
      const end = body.search(/\n\s*\}\);/);
      if (/\bstatus\b/.test(end > 0 ? body.slice(0, end) : body)) invStatus += 1;
    }
    if (pay || invStatus) found[relative(SRC, file).split(sep).join("/")] = { pay, invStatus };
  }
  return found;
}

type Tag = string;
const SITES: Record<string, { pay: number; invStatus: number; tag: Tag }> = {
  "bookkeeping/bookkeeping.service.ts": { pay: 0, invStatus: 1, tag: "adds-money" },
  "credit-notes/credit-notes.service.ts": {
    pay: 1, // W-1503 K3: the two restore deletes moved to the release door; one shrink update is left
    invStatus: 3,
    tag: "guarded:assertRestoreOpen (restore P-c, P-d); applies are adds-money",
  },
  "customers/customers.service.ts": { pay: 0, invStatus: 1, tag: "adds-money" },
  "import/import.service.ts": {
    pay: 0, // W-1503 K3: the placeholder delete moved to the release door
    // W-3478: the one re-import flip, the status after an imported payment, and the sweep at the end of a payments file.
    // The scan counts the due-date write beside the flip and not the flip: its `...next` hides the word `status`.
    invStatus: 3,
    tag: "exempt:the importer creates rows (a WRITTEN_OFF import is deliberate)",
  },
  "invoices/correction/mirror-door.ts": {
    pay: 0,
    invStatus: 1,
    tag: "exempt:a DRAFT's own details (notes, terms, dates), written right after its restatement; sets no status",
  },
  "invoices/delivery-payment-writer.ts": { pay: 0, invStatus: 1, tag: "adds-money" },
  "invoices/invoice-customer-move.ts": {
    pay: 0,
    invStatus: 1,
    tag: "exempt:the write is status-guarded to DRAFT (where status DRAFT) and sets no status, so a WRITTEN_OFF row never matches",
  },
  "invoices/invoice-draft-return.ts": {
    pay: 0,
    invStatus: 2,
    tag: "exempt:revert only takes SENT, VIEWED or OVERDUE (REVERTABLE_STATUSES) and reopen only PAID (loadReopenableInvoice), so WRITTEN_OFF is refused by its own status check",
  },
  "invoices/invoice-payments.ts": {
    pay: 2, // W-1900: updatePayment's update moved to payment-row-writer.ts
    invStatus: 3,
    tag: "guarded:assertNotWrittenOff and gateWriteOffGrow (edit, delete via P-b, bounce); the A6 skip is guarded: skip; bounce-fee: bills separately through nsf-fee-invoice.ts",
  },
  "invoices/invoice-void-tx.ts": {
    pay: 0, // W-1503 K3: the wallet-release delete moved to the release door
    invStatus: 1,
    tag: "guarded:assertNotWrittenOff early read plus the atomic claim (P-a); the delete is the wallet release after it",
  },
  "invoices/invoice-write-off.ts": {
    pay: 0,
    invStatus: 2, // W-3625: and the take-back, which reopens under the same lock and closes the ledger first
    tag: "exempt:the one writer of WRITTEN_OFF, and its take-back",
  },
  "invoices/invoices.service.ts": {
    pay: 0,
    invStatus: 6,
    tag: "guarded:unvoid assertNoNetWriteOff; the rest keep WRITTEN_OFF through statusFromPayments or refuse through invoice-edit-policy",
  },
  "invoices/issued-invoice-edit.ts": {
    pay: 0,
    invStatus: 1,
    tag: "exempt:refused for WRITTEN_OFF by invoice-edit-policy",
  },
  "invoices/locked-invoice-edit.ts": {
    pay: 0,
    invStatus: 1,
    tag: "exempt:refused for WRITTEN_OFF by invoice-edit-policy",
  },
  "invoices/order-edit-revert-set.ts": {
    pay: 0,
    invStatus: 1,
    tag: "exempt:WRITTEN_OFF is outside the revert set (B1607)",
  },
  // W-3415: a pay-out invoice that gave credit back keeps the day it was paid
  "invoices/orderless-cut.ts": {
    pay: 0,
    invStatus: 1,
    tag: "exempt:sets paidAt only, no status; a WRITTEN_OFF invoice is refused first, by invoice-edit-policy (the edit) and assertNotWrittenOff (the payment edit)",
  },
  "invoices/payment-image.ts": {
    pay: 4,
    invStatus: 0,
    tag: "exempt:receipt image columns only, no money or status",
  },
  "invoices/payment-void-tx.ts": {
    pay: 1,
    invStatus: 1,
    tag: "guarded:assertNotWrittenOff and gateWriteOffGrow (P-b)",
  },
  "invoices/price-adjustment-ledger.ts": {
    pay: 0,
    invStatus: 1,
    tag: "exempt:refuses WRITTEN_OFF itself",
  },
  // W-1503 K2a: the one create door; the nine create sites it replaced no longer write directly
  "invoices/payment-row-writer.ts": {
    pay: 3, // W-1900: the create door and the one row-edit write; W-1503 K3: the release delete
    invStatus: 0,
    tag: "guarded:the release door runs only after its callers' guards (the restores' assertRestoreOpen, the void claim, the order delete's up-front refusal); the create door adds money",
  },
  // W-1900: the cut's move writes one invoice status after the restate; it only lowers a PAID row and keeps the difference as credit
  "invoices/excess-to-credit.ts": {
    pay: 0,
    invStatus: 1,
    tag: "exempt:the cut judge refuses an invoice that is written off (assertNoWrittenOffInvoice) before any move is planned, and the status written is recomputed from confirmed money",
  },
  "orders/order-lifecycle.ts": {
    pay: 0,
    invStatus: 2,
    tag: "exempt:updates only shipping carrier, tracking and shipped-at on non-VOID invoices; it touches no money and no status",
  },
  "payment-review/payment-review-writer.ts": {
    pay: 1,
    invStatus: 0,
    tag: "exempt:W-1491 P2 flag and clear flag write disputedAt, disputedById and disputeReason only; no amount, no status, no invoice status",
  },
  "returns/cash-on-older-invoice.ts": {
    pay: 0,
    invStatus: 1,
    tag: "exempt:the write sets notes only, no status; a WRITTEN_OFF invoice is never offered (lookAtOlderInvoice: CLOSED)",
  },
  "system-config/settings.controller.ts": {
    pay: 1,
    invStatus: 0,
    tag: "exempt:tenant wipe deletes the tenant's rows whole",
  },
};

describe("W-1797: every InvoicePayment write site and every Invoice status write is tagged", () => {
  const found = scan();

  it("the registry equals the scan (a new, moved or untagged site fails here)", () => {
    const registry = Object.fromEntries(
      Object.entries(SITES).map(([k, v]) => [k, { pay: v.pay, invStatus: v.invStatus }]),
    );
    expect(found).toEqual(registry);
  });

  it("W-1903 (R9): the bounce door names where a bank fee on a written-off invoice goes", () => {
    expect(SITES["invoices/invoice-payments.ts"].tag).toContain(
      "bounce-fee: bills separately through nsf-fee-invoice.ts",
    );
  });

  it("every entry carries a tag from the closed set", () => {
    for (const [file, site] of Object.entries(SITES))
      expect({ file, tag: site.tag }).toEqual({
        file,
        tag: expect.stringMatching(/^(guarded:.+|adds-money|exempt:.+)$/),
      });
  });
});
