/**
 * W-1899 (panel decision 2026-12-10, "a new opener skips the undo"): every caller of the one single-payment void
 * (`voidPaymentInTx`) is classified here, by file#function and how many calls it makes. A staff void that reaches the void
 * writer by any door other than `runStaffVoid` would skip the kept-credit undo (and its reason, lock and budget), so a new
 * caller fails this pin until a person reads it, decides which class it is, and adds it.
 *
 * Comments are blanked, the detector has a self-test, and an empty scan fails.
 */
import { findCalls, scanSource } from "../testing/source-scan";

/** A call of the void writer: through the service (`deps.svc.`, `this.invoices.`), a deps object, or the bare function. */
const VOID_CALL = /(?:\bdeps\.svc\.|\bdeps\.|\bthis\.invoices\.|\breturn\s+)()voidPaymentInTx\s*\(/;

/** The classified callers: id = file#function, with the number of calls. */
export const VOID_PAYMENT_CALLERS: readonly { id: string; calls: number; klass: string }[] = [
  {
    id: "invoices/invoice-payments.ts#runStaffVoid",
    calls: 1,
    klass:
      "staff opener with undo: the one door for voidPayment, deletePayment and PATCH status VOID",
  },
  {
    id: "invoices/kept-credit-undo.ts#undoKeptCreditInTx",
    calls: 1,
    klass:
      "undo use and bounce use: one void per live use of the kept credit, SOURCE_VOIDED or SOURCE_BOUNCED",
  },
  {
    id: "orders/counter-sale/counter-sale-void.service.ts#voidInTx",
    calls: 1,
    klass: "counter sale: the tender rows of a voided till sale, under the shared close lock",
  },
  {
    id: "invoices/invoices.service.ts#voidPaymentInTx",
    calls: 1,
    klass: "the service's own binding of the one writer (deps wired once)",
  },
];

describe("W-1899: every caller of voidPaymentInTx has a class", () => {
  it("the scan sees the callers (an empty scan must not report green)", () => {
    expect(scanSource(VOID_CALL).length).toBeGreaterThanOrEqual(4);
  });

  it("the detector flags a call and ignores a comment and a definition", () => {
    const planted = [
      "class P {",
      "  async sneak(tx: any) {",
      "    await deps.svc.voidPaymentInTx(tx, after, a, b, tz, why, door);",
      "    // await deps.voidPaymentInTx(tx);",
      "  }",
      "  voidPaymentInTx(tx: any) {}",
      "}",
    ].join("\n");
    expect(findCalls("planted.ts", planted, VOID_CALL).map((s) => s.fn)).toEqual(["sneak"]);
  });

  it("every caller has a class", () => {
    const counts = new Map<string, number>();
    for (const s of scanSource(VOID_CALL)) {
      const id = `${s.file}#${s.fn}`;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    expect(Object.fromEntries(counts)).toEqual(
      Object.fromEntries(VOID_PAYMENT_CALLERS.map((c) => [c.id, c.calls])),
    );
    expect(VOID_PAYMENT_CALLERS).toHaveLength(4);
  });
});
