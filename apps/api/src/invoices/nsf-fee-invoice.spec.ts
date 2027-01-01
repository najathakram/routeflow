/**
 * W-1903: the bounce-fee placement module. Pure rules (placement by status, the one line builder, the buyer's fee note, the
 * delete guard) and the structural pin (L-406, L-377): one writer of the two link columns and of the NSF line.
 */
import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import {
  assertNotFeeInvoice,
  feeBillsSeparately,
  feeLinePriceLocked,
  nsfFeeLineData,
  shownNsfFee,
  withNsfFeeVisible,
} from "./nsf-fee-invoice";
import {
  customerMoveRefusal,
  isBillableCustomer,
  type CustomerMoveFacts,
} from "./invoice-customer-move";
import { isNsfLine } from "./nsf-line";
import { isPaidBackCharge } from "../common/invoiced-sales";
import { billsPaidOutCredit } from "@routeflow/types/payment-void-reason-copy";
import { pickCustomerInvoiceFields } from "../common/staff-only-fields";

const PLAIN = { feeForPaymentId: null, legacyDocumentId: null };

describe("feeBillsSeparately (R1): a WRITTEN_OFF invoice, or one that is no sale, bills its fee on its own invoice", () => {
  it.each(Object.values(InvoiceStatus))("%s", (status) => {
    expect(feeBillsSeparately({ status, ...PLAIN })).toBe(status === InvoiceStatus.WRITTEN_OFF);
  });
  it.each([
    ["bills paid-out credit (W-3415)", { feeForPaymentId: "paid-back:pay-1" }, true],
    ["is an opening balance: on it, as before", { legacyDocumentId: "doc-1" }, false],
    ["bills a returned-check fee: a sale", { feeForPaymentId: "pay-1" }, false],
  ])("a SENT invoice that %s", (_name, facts, separate) => {
    expect(feeBillsSeparately({ ...PLAIN, status: "SENT", ...facts })).toBe(separate);
  });
  it("the web's reading of the mark is this one", () => {
    for (const feeForPaymentId of ["paid-back:pay-1", "pay-1", null])
      expect(billsPaidOutCredit({ feeForPaymentId })).toBe(isPaidBackCharge({ feeForPaymentId }));
  });
});

describe("nsfFeeLineData (R2): one line for both placements", () => {
  it("carries the payment number, qty 1, the fee as price and subtotal, untaxed, stamped NSF_FEE", () => {
    const line = nsfFeeLineData({ paymentNumber: "PAY-1", reference: "1042" }, 25);
    expect(line).toMatchObject({
      qty: 1,
      unitPrice: 25,
      subtotal: 25,
      discount: 0,
      taxRate: 0,
      systemKind: "NSF_FEE",
    });
    expect(line.description.endsWith(" PAY-1")).toBe(true);
  });
  it("falls back to the check reference, then to the bare prefix", () => {
    const byRef = nsfFeeLineData({ paymentNumber: null, reference: "1042" }, 25).description;
    const bare = nsfFeeLineData({ paymentNumber: null, reference: null }, 25).description;
    expect(byRef).toBe(`${bare} 1042`);
    expect(bare.endsWith(" ")).toBe(false);
  });
  it("rounds the fee to the cent", () => {
    expect(nsfFeeLineData({}, 25.004).unitPrice).toBe(25);
    expect(nsfFeeLineData({}, 24.996).subtotal).toBe(25);
  });
});

describe("shownNsfFee (R7): a waived fee is never shown to the buyer as owed", () => {
  const linkedPay = { nsfFeeAmount: "25.00", nsfFeeInvoiceId: "fee-1" };
  it.each(["SENT", "VIEWED", "PARTIAL", "OVERDUE", "PAID", "WRITTEN_OFF"])(
    "a linked fee invoice that is %s shows 25",
    (status) => {
      expect(shownNsfFee(linkedPay, status)).toBe(25);
    },
  );
  it.each(["VOID", "DRAFT", null, undefined])(
    "a linked fee invoice that is %s shows nothing",
    (s) => {
      expect(shownNsfFee(linkedPay, s)).toBeNull();
    },
  );
  it("an unlinked (in-invoice) fee reads as today, whatever status is passed", () => {
    expect(shownNsfFee({ nsfFeeAmount: 25, nsfFeeInvoiceId: null }, undefined)).toBe(25);
    expect(shownNsfFee({ nsfFeeAmount: "25" }, "VOID")).toBe(25);
  });
  it("no fee on the payment is null", () => {
    expect(shownNsfFee({ nsfFeeAmount: null, nsfFeeInvoiceId: "fee-1" }, "SENT")).toBeNull();
    expect(shownNsfFee({ nsfFeeAmount: null }, undefined)).toBeNull();
  });
});

describe("the invoice-detail buyer reader shows a fee note only while the fee is billed (test 12)", () => {
  /** A bounced payment; `fee` is the fee invoice's status the loader read (undefined: no such invoice), null: unlinked. */
  const loaded = async (fee: string | null | undefined, id = `pay-${fee ?? "gone"}`) => {
    const base = {
      id,
      status: "VOID",
      checkStatus: "BOUNCED",
      amount: "40.00",
      nsfFeeAmount: "25.00",
      nsfFeeInvoiceId: fee === null ? null : `fee-${id}`,
    };
    const db = {
      invoice: {
        findMany: async () => (fee ? [{ id: `fee-${id}`, status: fee }] : []),
      },
    };
    return (await withNsfFeeVisible(db, [base]))[0];
  };
  const shown = (payments: unknown[]) =>
    (pickCustomerInvoiceFields({ id: "inv-1", payments }) as any).payments.map(
      (p: any) => p.nsfFeeAmount,
    );
  it("VOID, DRAFT or a missing fee invoice shows no note; SENT, PARTIAL, OVERDUE and PAID keep the stored 25.00", async () => {
    expect(shown([await loaded("VOID"), await loaded("DRAFT"), await loaded(undefined)])).toEqual([
      null,
      null,
      null,
    ]);
    const billed = [await loaded("SENT"), await loaded("PARTIAL"), await loaded("OVERDUE")];
    expect(shown([...billed, await loaded("PAID")])).toEqual(["25.00", "25.00", "25.00", "25.00"]);
  });
  it("a linked row the loader never saw reads as hidden (fail closed)", () => {
    expect(
      shown([
        {
          id: "p",
          status: "VOID",
          checkStatus: "BOUNCED",
          nsfFeeAmount: "25.00",
          nsfFeeInvoiceId: "fee-1",
        },
      ]),
    ).toEqual([null]);
  });
  it("guard: an unlinked in-invoice fee still reads 25.00, and neither the link nor the flag reaches the buyer", async () => {
    expect(shown([await loaded(null, "pay-inline")])).toEqual(["25.00"]);
    const [p] = (pickCustomerInvoiceFields({ id: "i", payments: [await loaded("SENT")] }) as any)
      .payments;
    expect(Object.keys(p)).not.toContain("nsfFeeInvoiceId");
    expect(Object.keys(p)).not.toContain("nsfFeeVisible");
  });
  it("the loader asks once for the whole page and not at all when nothing is linked", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    await withNsfFeeVisible({ invoice: { findMany } }, [{ nsfFeeInvoiceId: null }, {}]);
    expect(findMany).not.toHaveBeenCalled();
    await withNsfFeeVisible({ invoice: { findMany } }, [
      { nsfFeeInvoiceId: "a" },
      { nsfFeeInvoiceId: "b" },
      { nsfFeeInvoiceId: "a" },
    ]);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});

describe("assertNotFeeInvoice (R7): the delete guard", () => {
  it("refuses a fee invoice with the coded 409 and the void sentence", () => {
    let err: any;
    try {
      assertNotFeeInvoice({ feeForPaymentId: "pay-1" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      code: "NSF_FEE_INVOICE_LINKED",
      message: "This invoice bills a returned-check fee, so it can't be deleted. Void it instead.",
    });
  });
  it("a draft that bills paid-out credit can be deleted (W-3415: no payment row links to it)", () => {
    expect(() => assertNotFeeInvoice({ feeForPaymentId: "paid-back:pay-1" })).not.toThrow();
  });
  it("lets every other invoice through", () => {
    expect(() => assertNotFeeInvoice({ feeForPaymentId: null })).not.toThrow();
    expect(() => assertNotFeeInvoice({})).not.toThrow();
  });
});

describe("the customer rule (R6): one predicate shared with the customer move", () => {
  it.each([
    [{ deletedAt: null, supplierOnly: false, isWalkIn: false }, true],
    [{ deletedAt: new Date(), supplierOnly: false, isWalkIn: false }, false],
    [{ deletedAt: null, supplierOnly: true, isWalkIn: false }, false],
    [{ deletedAt: null, supplierOnly: false, isWalkIn: true }, false],
    [null, false],
  ])("%j is billable: %s", (customer, billable) => {
    expect(isBillableCustomer(customer)).toBe(billable);
  });

  /** A SENT or DRAFT invoice that bills a returned-check fee, every other fact clean. */
  const facts = (over: Partial<CustomerMoveFacts>): CustomerMoveFacts => ({
    expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    status: "DRAFT",
    actorIsAdmin: false,
    anyPaymentRows: false,
    nsfFeeLine: false,
    orderId: null,
    deliveryBatchId: null,
    livePayments: 0,
    sharedReceiptRows: 0,
    creditMemoLinks: 0,
    openPayRequests: 0,
    invoiceGroupId: null,
    feeForPaymentId: null,
    legacyDocumentId: null,
    recurringInvoiceId: null,
    estimateLinks: 0,
    claimedCommission: 0,
    order: null,
    target: {
      targetExempt: false,
      sameCustomer: false,
      deleted: false,
      supplierOnly: false,
      walkIn: false,
      inactive: false,
      name: "Acme",
    },
    totalsWouldChange: false,
    filedPeriod: false,
    ...over,
  });
  it("guard: the move refuses a fee invoice, NOT_DRAFT while issued, LINKED_DOCUMENT once a draft", () => {
    expect(customerMoveRefusal(facts({ status: "SENT", feeForPaymentId: "pay-1" }))).toBe(
      "NOT_DRAFT",
    );
    expect(customerMoveRefusal(facts({ status: "DRAFT", feeForPaymentId: "pay-1" }))).toBe(
      "LINKED_DOCUMENT",
    );
    expect(customerMoveRefusal(facts({ status: "DRAFT" }))).toBeNull();
  });
  it("guard (W-1909 one-step and W-1913 paid moves): an ADMIN cannot move a fee invoice to another customer", () => {
    // the real fee line: it loses its stamp, nsfFeeLine reads false and the first two cases below go red
    const nsfFeeLine = isNsfLine(nsfFeeLineData({ paymentNumber: "PAY-1" }, 25));
    expect(nsfFeeLine).toBe(true);
    const admin = { actorIsAdmin: true, feeForPaymentId: "pay-1" };
    expect(customerMoveRefusal(facts({ ...admin, status: "SENT", nsfFeeLine }))).toBe("NOT_DRAFT");
    const paid = {
      ...admin,
      status: "PAID",
      nsfFeeLine,
      paidBy: "NEW_CUSTOMER" as const,
      paidMoney: {
        cardOrOnline: false,
        groupTouchesOther: false,
        excessKept: false,
        linkedMoney: false,
      },
    };
    expect(customerMoveRefusal(facts(paid))).toBe("PAID_MONEY_LINKED");
    // the second wall: with the line fact false the link to the bounced payment still refuses
    expect(customerMoveRefusal(facts({ ...admin, status: "SENT", nsfFeeLine: false }))).toBe(
      "LINKED_DOCUMENT",
    );
  });
  it("the move's target rule is the shared predicate: a deleted, supplier-only or walk-in target is invalid", () => {
    for (const bad of [{ deleted: true }, { supplierOnly: true }, { walkIn: true }]) {
      const f = facts({});
      expect(customerMoveRefusal({ ...f, target: { ...f.target, ...bad } })).toBe("TARGET_INVALID");
    }
  });
});

describe("why the line can't be re-priced", () => {
  it("a returned-check fee keeps its words; credit paid out of an undone return speaks of neither fee nor bounce (W-3361)", () => {
    expect(feeLinePriceLocked(nsfFeeLineData({}, 25))).toBe(
      "The NSF fee line can't be re-priced. Void the bounce or issue a credit memo instead.",
    );
    // staff retyped the fee's text
    expect(feeLinePriceLocked({ description: "Bank charge, check 1042" })).toMatch(/^The NSF fee/);
    const said = feeLinePriceLocked({
      description: "Cash paid out on Dec 22 for RET-12. The goods are not back.",
    });
    expect(said).toBe(
      "This line bills credit that was already paid out, so its price can't change. To waive the amount, void this invoice.",
    );
    expect(
      feeLinePriceLocked({
        description: "Cash paid out on Dec 3. The payment it came from never arrived.",
      }),
    ).toBe(
      "This line bills credit that was paid out before its payment failed, so its price can't change. To waive the amount, void this invoice.",
    );
  });
});

/** The structural pin: reads the production sources (spec and testing files excluded). */
const SRC = join(__dirname, "..");
function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "testing") sources(p, out);
    } else if (/\.ts$/.test(e.name) && !/\.(spec|test|d)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
/** A line that gives either link column a value (or declares it): a key followed by anything but a select's `true`. */
const LINK_KEY = /\b(feeForPaymentId|nsfFeeInvoiceId)\s*:\s*(?!\s|true\b|false\b)/g;
const NSF_LINE_WRITE = /systemKind:\s*InvoiceItemSystemKind\.NSF_FEE\b/g;
const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const hits = (re: RegExp, text: string) => [...strip(text).matchAll(re)].length;
function scan(read: (file: string) => string = (f) => readFileSync(f, "utf8")) {
  const link: Record<string, number> = {};
  const line: Record<string, number> = {};
  const calls: Record<string, number> = {};
  for (const file of sources(SRC)) {
    const text = read(file);
    const rel = relative(SRC, file).split(sep).join("/");
    const l = hits(LINK_KEY, text);
    const n = hits(NSF_LINE_WRITE, text);
    const c = [...strip(text).matchAll(/(?<!function\s)\bnsfFeeLineData\(/g)].length;
    if (l) link[rel] = l;
    if (n) line[rel] = n;
    if (c) calls[rel] = c;
  }
  return { link, line, calls };
}

describe("one writer of the link columns and of the NSF line (L-406, test 13)", () => {
  const found = scan();
  it("the link columns are written in the fee invoice create, the bounce's compare-and-swap, and for the paid-back mark its copy and its clearing (the rest only read them)", () => {
    expect(found.link).toEqual({
      "common/invoiced-sales.ts": 1, // W-3415: the sales filter leaves out a paid-back charge, never a write
      "invoices/nsf-fee-invoice.ts": 1, // feeForPaymentId on the fee invoice
      "invoices/invoice-payments.ts": 1, // nsfFeeInvoiceId in the bounce compare-and-swap data (no second payment update)
      "invoices/invoice-edit-figures.ts": 1, // W-3415: the mark is cleared when no pay-out line is left
      "invoices/issued-edit-verdict.ts": 1, // W-3415: hands the mark to the edit decision, never a write
      "invoices/invoices.service.ts": 2, // W-3415: a copy keeps the paid-back mark (the key and its value)
      "invoices/invoice-customer-move.ts": 2, // the facts type and the facts read: a refusal, never a write
    });
  });
  it("the NSF line's systemKind is stamped in nsf-fee-invoice.ts only", () => {
    expect(found.line).toEqual({ "invoices/nsf-fee-invoice.ts": 1 });
  });
  it("every placement builds the line through nsfFeeLineData: the in-invoice writer, the fee-invoice writer and the paid-out line", () => {
    expect(found.calls).toEqual({
      "invoices/invoice-payments.ts": 1,
      "invoices/nsf-fee-invoice.ts": 2, // the fee, and paidOutLineData (W-3361, W-3415)
    });
  });
  it("probes (L-377): the scan goes red on a second writer, and sees a select as a read", () => {
    const rogue = scan((f) =>
      f.split(sep).join("/").endsWith("invoices/invoices.service.ts")
        ? `${readFileSync(f, "utf8")}\ntx.invoice.update({ data: { feeForPaymentId: x } });\n` +
          `const l = { systemKind: InvoiceItemSystemKind.NSF_FEE };\n`
        : readFileSync(f, "utf8"),
    );
    expect(rogue.link["invoices/invoices.service.ts"]).toBe(3);
    expect(rogue.line["invoices/invoices.service.ts"]).toBe(1);
    expect(hits(LINK_KEY, "select: { feeForPaymentId: true, nsfFeeInvoiceId: false }")).toBe(0);
  });
  it("the scan found the module (it would pass on an empty tree otherwise)", () => {
    expect(Object.keys(found.link).length).toBeGreaterThan(0);
  });
});
