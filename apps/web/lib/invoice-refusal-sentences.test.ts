import * as fs from "fs";
import * as path from "path";
import { API_ERROR_CODES } from "@routeflow/types";
import { codedToastCopy, genericToastCopy } from "./generic-toast-copy";
import { unvoidFailureCopy } from "./unvoid-refusal-copy";

/**
 * W-3624: a refusal of an invoice action never tells a person less than the server does: a name, a number or an amount in
 * the server's sentence stays on screen. `source` is the whole sentence as the API file writes it, so a reworded one fails here.
 */
const ROOT = path.join(__dirname, "../../..");
const FALLBACK = "the page's own sentence";
const err = (message: unknown, code?: string, status = 400) => ({
  response: { status, data: { message, periodKey: "2026-09", ...(code && { code }) } },
});

type Row = [file: string, source: string, message: string, shown: string, code?: string];
const INV = "apps/api/src/invoices";
const CONFIRM = "packages/pricing/src/payment-confirmation.ts";
const MONEY = "apps/api/src/common/money-invariants.util.ts";
const PLAN = `${INV}/invoice-edit-plan.ts`;
const UNIT = `${INV}/invoice-unit-line.ts`;
const PAY = `${INV}/invoice-payments.ts`;
const GUARD = `${INV}/invoice-send-guard.ts`;

const ROWS: Row[] = [
  // Record payment
  [
    CONFIRM,
    "Payment exceeds remaining balance of ${remaining.toFixed(2)}",
    "Payment exceeds remaining balance of 15.00",
    "This payment is more than the $15.00 still open on this invoice. Enter $15.00 or less.",
  ],
  [
    CONFIRM,
    "Invoice is already fully paid",
    "Invoice is already fully paid",
    "Invoice is already fully paid.",
  ],
  [
    CONFIRM,
    "Invoice's remaining balance is already reserved by unconfirmed payments",
    "Invoice's remaining balance is already reserved by unconfirmed payments",
    "Invoice's remaining balance is already reserved by unconfirmed payments.",
  ],
  [
    `${INV}/payment-check-fields.ts`,
    "checkDate must be a real calendar day (YYYY-MM-DD)",
    "checkDate must be a real calendar day (YYYY-MM-DD)",
    "The check date isn't a real date. Pick it again.",
  ],
  [
    "apps/api/src/common/paid-instant.ts",
    "${field} must be a real calendar date",
    "paidAt must be a real calendar date",
    "The paid date isn't a real date. Pick it again.",
  ],
  [
    `${INV}/payment-method-rules.ts`,
    "Use the dedicated 'Apply Credit Memo' or 'Apply Advance Payment' actions for these methods so the source balance is properly debited.",
    "Use the dedicated 'Apply Credit Memo' or 'Apply Advance Payment' actions for these methods so the source balance is properly debited.",
    "Use the dedicated 'Apply Credit Memo' or 'Apply Advance Payment' actions for these methods so the source balance is properly debited.",
  ],
  // Write off
  [
    GUARD,
    "Cannot write off an invoice with status ${status}",
    "Cannot write off an invoice with status PAID",
    "This invoice can't be written off. Its status is paid.",
  ],
  [
    GUARD,
    "Cannot write off an invoice with status ${status}",
    "Cannot write off an invoice with status DRAFT",
    "This invoice can't be written off. Its status is draft.",
  ],
  [
    `${INV}/invoice-write-off.ts`,
    "A reason is required",
    "A reason is required",
    "A reason is required.",
  ],
  // Check status
  [
    PAY,
    "Check status can only be set on CHECK payments",
    "Check status can only be set on CHECK payments",
    "Check status can only be set on CHECK payments.",
  ],
  [
    PAY,
    "Payment is voided — its check status can no longer change",
    "Payment is voided — its check status can no longer change",
    "Payment is voided — its check status can no longer change.",
  ],
  [
    PAY,
    "Cannot move check from ${current} to ${dto.status}",
    "Cannot move check from CLEARED to DEPOSITED",
    "This check is cleared now, so it can't be marked deposited.",
  ],
  [
    `${INV}/kept-credit-undo.ts`,
    "This payment's rows belong to more than one customer, so its kept credit cannot be undone as one receipt.",
    "This payment's rows belong to more than one customer, so its kept credit cannot be undone as one receipt.",
    "This payment's rows belong to more than one customer, so its kept credit cannot be undone as one receipt.",
  ],
  // Remove credit
  [
    "apps/api/src/credit-notes/credit-notes.service.ts",
    "This credit memo has no active application to that invoice",
    "This credit memo has no active application to that invoice",
    "This credit memo has no active application to that invoice.",
  ],
  // Revert to draft
  [
    GUARD,
    "Only SENT, VIEWED, or OVERDUE invoices with no payments can be reverted to Draft. Current status: ${status}",
    "Only SENT, VIEWED, or OVERDUE invoices with no payments can be reverted to Draft. Current status: PARTIAL",
    "Only a sent invoice with no payments can go back to draft. This one's status is part paid.",
  ],
  [
    GUARD,
    "Cannot revert to Draft: this invoice has payments recorded. Void it instead.",
    "Cannot revert to Draft: this invoice has payments recorded. Void it instead.",
    "This invoice has payments recorded, so it can't go back to draft. Void those payments first.",
  ],
  // Invoice edit: discounts and totals
  [
    MONEY,
    "Invoice discount (${formatMoney(after.discount)}) cannot exceed subtotal (${formatMoney(after.subtotal)}).",
    "Invoice discount ($50.00) cannot exceed subtotal ($35.00).",
    "Invoice discount ($50.00) cannot exceed subtotal ($35.00).",
  ],
  [
    MONEY,
    'Line item "${item.description}" has a negative subtotal (${subtotal}). Discount cannot exceed line total.',
    'Line item "Acme Cola 12 "Zero"" has a negative subtotal (-5.5). Discount cannot exceed line total.',
    'Line item "Acme Cola 12 "Zero"" has a negative subtotal (-5.5). Discount cannot exceed line total.',
  ],
  [
    MONEY,
    "Invoice subtotal cannot be negative (${formatMoney(after.subtotal)}). Check the line discounts.",
    "Invoice subtotal cannot be negative (-$35.00). Check the line discounts.",
    "Invoice subtotal cannot be negative (-$35.00). Check the line discounts.",
  ],
  [
    MONEY,
    "Invoice total cannot be negative (calculated: ${formatMoney(after.total)}).",
    "Invoice total cannot be negative (calculated: -$5.00).",
    "Invoice total cannot be negative (calculated: -$5.00).",
  ],
  [
    MONEY,
    "${label} is not a valid number.",
    "Line 2 unitPrice is not a valid number.",
    "Line 2 has a number that isn't valid. Check its quantity, price and discount.",
    "MONEY_INVARIANT",
  ],
  [
    MONEY,
    "${label} holds a stored amount that is not a valid number; it has to be repaired before this can proceed.",
    "Invoice line 3f0c subtotal holds a stored amount that is not a valid number; it has to be repaired before this can proceed.",
    "An amount already saved here isn't a valid number and has to be repaired. Contact support.",
    "MONEY_INVARIANT",
  ],
  ...["The invoice discount", "The shipping fee"].map((field): Row => {
    const said = `${field} is not a valid number.`;
    return [MONEY, `check("${field}"`, said, said, "MONEY_INVARIANT"];
  }),
  // Invoice edit: boxes and pieces
  [
    PLAN,
    "set the box and piece count for ${lineLabel(item)} to edit it",
    "set the box and piece count for Acme Cola 12oz to edit it",
    "Enter the pieces per box for Acme Cola 12oz, then save again.",
  ],
  [
    PLAN,
    'Line "${lineLabel(item)}": unitsPerBox must be a whole number of 2 or more',
    'Line "Acme Cola": unitsPerBox must be a whole number of 2 or more',
    "Acme Cola: the units per box must be a whole number, 2 or more.",
  ],
  [
    PLAN,
    'Line "${lineLabel(item)}": the split implies pack ${splitPack} but this line\'s pack is ${ownPack}; set unitsPerBox ${splitPack} to re-pack it',
    `Line "Acme Cola": the split implies pack 24 but this line's pack is 12; set unitsPerBox 24 to re-pack it`,
    "Acme Cola: the boxes and pieces come to 24 per box, but this line has 12 per box. Check them.",
  ],
  [
    PLAN,
    'Line "${lineLabel(item)}": the pack ${explicit} disagrees with this line\'s own pack ${recovered}',
    `Line "Acme Cola": the pack 24 disagrees with this line's own pack 12`,
    "Acme Cola: 24 per box was sent, but this line has 12 per box. Check it, then save again.",
  ],
  [
    PLAN,
    'Line "${lineLabel(item)}": qty ${item.qty} is not ${boxes ?? 0} boxes x ${explicit} + ${pieces ?? 0} pieces',
    'Line "Acme Cola": qty 30 is not 2 boxes x 12 + 5 pieces',
    "Acme Cola: a quantity of 30 isn't 2 boxes of 12 plus 5 pieces. Check the counts.",
  ],
  [
    "packages/pricing/src/pricing.ts",
    'boxes/pieces given (boxes:${input.boxes ?? 0}, pieces:${input.pieces ?? 0}) but no pack resolves (unitsPerBox:${input.unitsPerBox ?? "none"}) — the split has no denominator, so it cannot be priced and would be silently dropped',
    'Line "Acme Cola": boxes/pieces given (boxes:2, pieces:5) but no pack resolves (unitsPerBox:none) — the split has no denominator, so it cannot be priced and would be silently dropped',
    "Acme Cola has 2 boxes and 5 pieces, but its units per box aren't set. Set them, or enter only a quantity.",
  ],
  // Invoice edit: a line sold by a unit
  [
    UNIT,
    "A line sold by the ${label} takes a quantity of ${label} units and a price only — leave boxes, pieces and promotions out.",
    "A line sold by the Case takes a quantity of Case units and a price only — leave boxes, pieces and promotions out.",
    "A line sold by the Case takes a quantity of Case units and a price only — leave boxes, pieces and promotions out.",
  ],
  [
    UNIT,
    "A line sold by the ${label} needs a whole number of ${label}.",
    "A line sold by the Case needs a whole number of Case.",
    "A line sold by the Case needs a whole number of Case.",
  ],
  [
    UNIT,
    '${item.qty} x ${label} is ${qty.toLocaleString("en-US")} pieces — over the ${MAX_LINE_QTY.toLocaleString("en-US")} a single line can hold.',
    "900000 x Case is 21,600,000 pieces — over the 9,999,999 a single line can hold.",
    "900000 x Case is 21,600,000 pieces — over the 9,999,999 a single line can hold.",
  ],
  [
    UNIT,
    "This line's total is over the ${MAX_LINE_SUBTOTAL} one line can hold.",
    "This line's total is over the 99999999.99 one line can hold.",
    "This line's total is over the 99999999.99 one line can hold.",
  ],
  // Invoice edit: the rest
  [
    `${INV}/locked-invoice-edit.ts`,
    "Only DRAFT invoices can be edited",
    "Only DRAFT invoices can be edited",
    "Only DRAFT invoices can be edited.",
  ],
  [
    `${INV}/invoice-customer-move.ts`,
    "Saving cannot change the customer. Use Change customer on the invoice to move it to another customer.",
    "Saving cannot change the customer. Use Change customer on the invoice to move it to another customer.",
    "Saving cannot change the customer. Use Change customer on the invoice to move it to another customer.",
    "INVOICE_CUSTOMER_CHANGE_NOT_IN_EDIT",
  ],
  [
    `${INV}/nsf-line-tax-guard.ts`,
    "The NSF fee line is never taxed — set its tax rate to 0.",
    "The NSF fee line is never taxed — set its tax rate to 0.",
    "The NSF fee line is never taxed — set its tax rate to 0.",
    "NSF_LINE_UNTAXED",
  ],
  [
    `${INV}/invoice-edit-figures.ts`,
    "Selling by a unit can't be set on an invoice edit yet.",
    "Selling by a unit can't be set on an invoice edit yet.",
    "Selling by a unit can't be set on an invoice edit yet.",
  ],
  [
    `${INV}/invoice-restriction-lines.ts`,
    "The invoice changed while your edit was being applied — review it and try again.",
    "The invoice changed while your edit was being applied — review it and try again.",
    "This invoice changed while your edit was being saved. Review it, then save again.",
    "INVOICE_CHANGED_DURING_EDIT",
  ],
  ...[
    "A mixed-pack line can only change by whole boxes.",
    "This line's components no longer match its quantity.",
  ].map((said): Row => [`${INV}/invoice-composed-edit.ts`, said, said, said, "COMPOSED_LINE_EDIT"]),
];

/** Sentences a code answers for: its own words come first, on every page. */
const CODED: Array<[file: string, source: string, message: string]> = [
  [
    "apps/api/src/regulated/filing-lock.ts",
    "The ${hit.filing.periodKey} filing for this category is locked: the regulated ledger cannot take a row for ${hit.periodBucket}.",
    "The 2026-09 filing for this category is locked: the regulated ledger cannot take a row for 2026-09.",
  ],
  [
    `${INV}/invoice-write-off.ts`,
    "This invoice is already written off.",
    "This invoice is already written off.",
  ],
  [
    "apps/api/src/credit-notes/sourced-credit-guard.ts",
    "Credit memo ${cn?.creditNoteNumber ?? id} came from a deleted invoice. Void that credit memo first, then try again.",
    "Credit memo CN-2026-0042 came from a deleted invoice. Void that credit memo first, then try again.",
  ],
];
/** A server file, with the pieces of a sentence split over lines joined. */
const serverText = (file: string) =>
  fs.readFileSync(path.join(ROOT, file), "utf8").replace(/[`"] \+\s+[`"]/g, "");

describe("W-3624: a code's own answer always wins over a listed sentence", () => {
  it.each(CODED)("%s still says it", (file, source) => {
    expect(serverText(file)).toContain(source);
  });

  it("no server sentence changes what a code already answers", () => {
    const sentences = [...ROWS.map((r) => r[2]), ...CODED.map((r) => r[2])];
    const changed = Object.values(API_ERROR_CODES).flatMap((code) => {
      const own = codedToastCopy(err("raw server text", code, 409));
      if (!own || own === "raw server text") return []; // no answer, or the server's own words by design
      return sentences
        .filter((said) => codedToastCopy(err(said, code, 409)) !== own)
        .map((said) => `${code}: ${said}`);
    });
    expect(changed).toEqual([]);
  });
});

describe("W-3624: a refused invoice action keeps the server's facts", () => {
  it.each(ROWS.map((row) => [row[1], row] as const))("%s", (_source, row) => {
    const [file, source, message, shown, code] = row;
    expect(serverText(file)).toContain(source);
    expect(genericToastCopy(err(message, code), FALLBACK)).toBe(shown);
  });

  it("a longer or changed text is not one of these sentences", () => {
    for (const text of [
      "Payment exceeds remaining balance of 15.00 for tenant 7",
      "Error: Invoice is already fully paid",
      "Cannot move check from <b> to X",
    ])
      expect(genericToastCopy(err(text), FALLBACK)).toBe(FALLBACK);
  });
});

/** The class-validator list of a refused body: the field in plain words, with its limit. */
describe("W-3624: a refused field is named, with its limit", () => {
  it.each([
    [["amount must not be less than 0.01"], "The amount must not be less than 0.01."],
    [
      [
        "items.1.qty must not be less than 0.001",
        "items.1.qty must be a number conforming to the specified constraints",
      ],
      "Line 2: The quantity must not be less than 0.001. Line 2: The quantity must be a number conforming to the specified constraints.",
    ],
    [
      ["reason must be shorter than or equal to 500 characters"],
      "The reason must be shorter than or equal to 500 characters.",
    ],
    [
      ["items.0.taxRate must not be greater than 1", "discount must not be less than 0"],
      "Line 1: The tax rate must not be greater than 1. The discount must not be less than 0.",
    ],
    [
      ["items.0.Tax rate can have at most 4 decimal places (for example 8.875)"],
      "Line 1: Tax rate can have at most 4 decimal places (for example 8.875).",
    ],
    [
      ["paidAt must be a valid ISO 8601 date string"],
      "The payment date must be a valid ISO 8601 date string.",
    ],
  ])("%j", (message, shown) => {
    expect(genericToastCopy(err(message), FALLBACK)).toBe(shown);
  });

  it("a developer's field name is never shown", () => {
    for (const message of [
      ["property foo should not exist"],
      ["seenBalance must not be less than 0"],
    ])
      expect(genericToastCopy(err(message), FALLBACK)).toBe(FALLBACK);
  });
});

describe("W-3624: a refused unvoid says why", () => {
  it.each([
    [
      403,
      undefined,
      "Forbidden",
      "Your account can't do this. Ask whoever manages your account for access.",
    ],
    [404, undefined, "Invoice not found", "That item no longer exists. Refresh and try again."],
    [
      409,
      "LEDGER_PERIOD_LOCKED",
      "The 2026-09 filing for this category is locked: the regulated ledger cannot take a row for 2026-09.",
      "The 2026-09 filing is locked. Unvoid this invoice again later today.",
    ],
    [
      400,
      undefined,
      "Only VOID invoices can be unvoided. Current status: DRAFT",
      "This invoice is no longer void. Reload it to see where it stands.",
    ],
    [409, undefined, "text", "The invoice wasn't unvoided. Refresh to see where it stands."],
  ])("%s %s", (status, code, message, shown) => {
    expect(unvoidFailureCopy(err(message, code, status))).toBe(shown);
  });
});
