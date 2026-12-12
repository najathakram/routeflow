/**
 * W-1471 A2 (SA-1549, decision 2026-11-27 "Stale-read refusal"): the allocation guard.
 *
 * `assertAllocationBasis` runs after the id-sorted lock and the per-row checks, before any row is written.
 * - SEEN_MATCHES (the staff route): each row's `seenBalance` (the server figure the screen showed) must equal
 *   the fresh balance in cents, or the whole payment is refused 409 ALLOCATION_BALANCE_CHANGED with every changed
 *   invoice's fresh balance. Seen matches and the amount is above the balance: deliberate, [L-O2] unchanged.
 *   A row with no `seenBalance` (an old client) is skipped and reported, until A7.
 * - WITHIN_BALANCE (buyer card settle, buyer cash approval): the amount allocated to an invoice above its fresh
 *   balance is refused with the same code (it was an uncoded 409 message).
 */
import { ConflictException } from "@nestjs/common";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { assertAllocationBasis, freshAllocationBalance } from "./allocation-guard";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { AllocationDto, type StandalonePaymentOpts } from "./dto/create-invoice.dto";

const row = (over: Partial<Parameters<typeof assertAllocationBasis>[1][number]> = {}) => ({
  invoiceId: "inv-b",
  invoiceNumber: "INV-B",
  amount: 100,
  balance: 100,
  ...over,
});

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as ConflictException;
  }
  throw new Error("expected a refusal");
};

describe("W-1471 A2: assertAllocationBasis", () => {
  describe("SEEN_MATCHES", () => {
    it("a balance that moved since the screen read it is refused 409 ALLOCATION_BALANCE_CHANGED with the fresh figure", () => {
      const e = refusal(() =>
        assertAllocationBasis("SEEN_MATCHES", [row({ seenBalance: 100, balance: 70 })]),
      );
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.getResponse()).toMatchObject({
        code: API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED,
        changed: [{ invoiceId: "inv-b", invoiceNumber: "INV-B", seenBalance: 100, balance: 70 }],
      });
    });

    it("collects EVERY changed row, not only the first", () => {
      const e = refusal(() =>
        assertAllocationBasis("SEEN_MATCHES", [
          row({ invoiceId: "inv-a", invoiceNumber: "INV-A", seenBalance: 50, balance: 40 }),
          row({ invoiceId: "inv-b", invoiceNumber: "INV-B", seenBalance: 80, balance: 80 }),
          row({ invoiceId: "inv-c", invoiceNumber: "INV-C", seenBalance: 30, balance: 0 }),
        ]),
      );
      expect((e.getResponse() as any).changed.map((c: any) => c.invoiceId)).toEqual([
        "inv-a",
        "inv-c",
      ]);
    });

    it("compares in whole cents: 99.999 is never accepted as 100.00", () => {
      expect(() =>
        assertAllocationBasis("SEEN_MATCHES", [row({ seenBalance: 99.999, balance: 100 })]),
      ).toThrow(ConflictException);
      expect(() =>
        assertAllocationBasis("SEEN_MATCHES", [row({ seenBalance: 100.001, balance: 100 })]),
      ).toThrow(ConflictException);
    });

    it("float dust in the fresh figure is not a change (0.1 + 0.2 reads 0.30)", () => {
      expect(() =>
        assertAllocationBasis("SEEN_MATCHES", [row({ seenBalance: 0.3, balance: 0.1 + 0.2 })]),
      ).not.toThrow();
    });

    it("a settled invoice reads 0 on both sides, so a deliberate overpay does not 409 forever", () => {
      expect(() =>
        assertAllocationBasis("SEEN_MATCHES", [row({ seenBalance: 0, balance: 0, amount: 25 })]),
      ).not.toThrow();
    });

    it("[L-O2] seen matches and the amount is above the balance: deliberate, allowed", () => {
      expect(() =>
        assertAllocationBasis("SEEN_MATCHES", [row({ seenBalance: 70, balance: 70, amount: 90 })]),
      ).not.toThrow();
    });

    it("a negative or non-finite seen figure is a change, never a crash", () => {
      for (const seenBalance of [-5, Number.NaN, Number.POSITIVE_INFINITY])
        expect(() =>
          assertAllocationBasis("SEEN_MATCHES", [row({ seenBalance, balance: 5 })]),
        ).toThrow(ConflictException);
    });

    it("a row with no seenBalance (an old client) is skipped and reported, until A7", () => {
      const out = assertAllocationBasis("SEEN_MATCHES", [
        row({ invoiceId: "inv-a", balance: 10, amount: 500 }),
        row({ invoiceId: "inv-b", seenBalance: null, balance: 10 }),
        row({ invoiceId: "inv-c", seenBalance: 10, balance: 10 }),
      ]);
      expect(out.unchecked).toEqual(["inv-a", "inv-b"]);
    });
  });

  describe("WITHIN_BALANCE", () => {
    it("an amount above the fresh balance is refused with the same code", () => {
      const e = refusal(() =>
        assertAllocationBasis("WITHIN_BALANCE", [row({ amount: 100, balance: 70 })]),
      );
      expect(e.getResponse()).toMatchObject({
        code: API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED,
        changed: [{ invoiceId: "inv-b", balance: 70 }],
      });
    });

    it("the exact balance, or less, passes; a seenBalance is not read in this mode", () => {
      expect(() =>
        assertAllocationBasis("WITHIN_BALANCE", [
          row({ amount: 70, balance: 70, seenBalance: 999 }),
          row({ invoiceId: "inv-c", amount: 10, balance: 70 }),
        ]),
      ).not.toThrow();
    });

    it("two rows on one invoice are summed against its balance", () => {
      expect(() =>
        assertAllocationBasis("WITHIN_BALANCE", [
          row({ amount: 40, balance: 70 }),
          row({ amount: 40, balance: 70 }),
        ]),
      ).toThrow(ConflictException);
    });

    it("compares in cents: 70.004 against 70.00 passes, 70.01 does not", () => {
      expect(() =>
        assertAllocationBasis("WITHIN_BALANCE", [row({ amount: 70.004, balance: 70 })]),
      ).not.toThrow();
      expect(() =>
        assertAllocationBasis("WITHIN_BALANCE", [row({ amount: 70.01, balance: 70 })]),
      ).toThrow(ConflictException);
    });
  });

  describe("freshAllocationBalance: the invoice list's figure (classifyInvoiceBalance)", () => {
    it("total minus CONFIRMED payments only, floored at 0", () => {
      expect(
        freshAllocationBalance({
          status: "SENT",
          total: 100,
          payments: [
            { amount: 30, status: "PAID" },
            { amount: 50, status: "DRAFT" },
          ],
        } as any),
      ).toBe(70);
      expect(
        freshAllocationBalance({
          status: "SENT",
          total: 100,
          payments: [{ amount: 130, status: "PAID" }],
        } as any),
      ).toBe(0);
    });

    it("a PAID invoice reads 0", () => {
      expect(freshAllocationBalance({ status: "PAID", total: 100, payments: [] } as any)).toBe(0);
    });
  });

  it("AllocationDto: seenBalance is optional, whole cents, never null or negative", async () => {
    const errors = async (seenBalance: unknown) =>
      (
        await validate(
          plainToInstance(AllocationDto, { invoiceId: "inv-b", amount: 10, seenBalance }),
        )
      ).length;
    expect(await errors(undefined)).toBe(0);
    expect(await errors(100)).toBe(0);
    expect(await errors(0)).toBe(0);
    expect(await errors(99.999)).toBeGreaterThan(0);
    expect(await errors(null)).toBeGreaterThan(0);
    expect(await errors(-1)).toBeGreaterThan(0);
  });

  it("allocationCheck is a REQUIRED writer option with no default (the compiler finds every caller)", () => {
    // @ts-expect-error allocationCheck is required: making it optional turns this line into a spec type error
    const missing: StandalonePaymentOpts = { source: "STAFF_ALLOCATION" };
    const given: StandalonePaymentOpts = {
      by: TEST_RECORDER,
      source: "STAFF_ALLOCATION",
      allocationCheck: "SEEN_MATCHES",
    };
    expect([missing.source, given.allocationCheck]).toEqual(["STAFF_ALLOCATION", "SEEN_MATCHES"]);
  });
});
