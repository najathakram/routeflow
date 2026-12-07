import { readFileSync } from "node:fs";
import { join } from "node:path";
/**
 * W-1474 R3: the server's payment-method list and resolver are a literal copy of the shared file
 * (packages/types/payment-method-copy.ts), which the API cannot import at runtime. This pins them equal.
 */
import {
  ALWAYS_ON_PAYMENT_METHOD as SHARED_ALWAYS_ON,
  CHECK_BANK_MAX_LENGTH,
  CHECK_NUMBER_MAX_LENGTH,
  NO_DEFAULT_PAYMENT_METHOD,
  SELECTABLE_PAYMENT_METHODS,
  resolvePaymentMethods as sharedResolve,
} from "@routeflow/types";
import {
  ALWAYS_ON_PAYMENT_METHOD,
  DEFAULT_PAYMENT_METHOD_VALUES,
  STAFF_PAYMENT_METHODS,
} from "../policy/policy-registry";
import { resolvePaymentMethods as serverResolve } from "./payment-method-rules";

describe("W-1474 R3: the shared method list and the server copy", () => {
  it("the selectable list, its order and the always-on method are the shared file's", () => {
    expect([...STAFF_PAYMENT_METHODS]).toEqual([...SELECTABLE_PAYMENT_METHODS]);
    expect(ALWAYS_ON_PAYMENT_METHOD).toBe(SHARED_ALWAYS_ON);
    expect(DEFAULT_PAYMENT_METHOD_VALUES).toContain(NO_DEFAULT_PAYMENT_METHOD);
  });

  it("resolvePaymentMethods returns no default when the default is not in the set", () => {
    expect(
      sharedResolve({ paymentMethods: ["CASH", "OTHER"], defaultPaymentMethod: "CHECK" }),
    ).toEqual({ methods: ["CASH", "OTHER"], defaultMethod: null });
    expect(
      sharedResolve({ paymentMethods: ["CASH", "OTHER"], defaultPaymentMethod: "CASH" }),
    ).toEqual({ methods: ["CASH", "OTHER"], defaultMethod: "CASH" });
  });

  it("unset is all six with no default; Other is always on; order is the display order", () => {
    expect(sharedResolve()).toEqual({
      methods: [...SELECTABLE_PAYMENT_METHODS],
      defaultMethod: null,
    });
    expect(sharedResolve({ paymentMethods: ["ACH", "CASH"] }).methods).toEqual([
      "CASH",
      "ACH",
      "OTHER",
    ]);
    expect(sharedResolve({ defaultPaymentMethod: "none" }).defaultMethod).toBeNull();
    expect(sharedResolve({ defaultPaymentMethod: "CREDIT_NOTE" }).defaultMethod).toBeNull();
    expect(sharedResolve({ paymentMethods: ["CREDIT_NOTE"] }).methods).toEqual([
      ...SELECTABLE_PAYMENT_METHODS,
    ]);
  });

  it("the server resolver gives the same answer as the shared one on every case", () => {
    const lists: Array<string[] | null | undefined> = [
      undefined,
      null,
      [],
      ["CASH"],
      ["CASH", "OTHER"],
      ["ACH", "ZELLE"],
      ["CREDIT_NOTE", "ADVANCE"],
      [...SELECTABLE_PAYMENT_METHODS],
    ];
    const defaults = [undefined, null, "none", "CASH", "CHECK", "OTHER", "ADVANCE", "bogus"];
    for (const paymentMethods of lists) {
      for (const defaultPaymentMethod of defaults) {
        const p = { paymentMethods, defaultPaymentMethod };
        expect([p, serverResolve(p)]).toEqual([p, sharedResolve(p)]);
      }
    }
  });
});

describe("W-1474 R4w: a check's number and bank limits in the DTOs are the shared constants", () => {
  const read = (rel: string) => readFileSync(join(__dirname, rel), "utf8");
  const src =
    read("dto/create-invoice.dto.ts") + " " + read("../customers/dto/advance-payment.dto.ts");
  const limits = (field: string) =>
    [...src.matchAll(new RegExp("@MaxLength[(]([0-9]+)[)] +" + field + "[?]:", "g"))].map((m) =>
      Number(m[1]),
    );

  it("every checkNumber and bankName DTO field carries the shared limit", () => {
    const numbers = limits("checkNumber");
    const banks = limits("bankName");
    expect(numbers.length).toBeGreaterThanOrEqual(4);
    expect(banks.length).toBeGreaterThanOrEqual(3);
    expect(new Set(numbers)).toEqual(new Set([CHECK_NUMBER_MAX_LENGTH]));
    expect(new Set(banks)).toEqual(new Set([CHECK_BANK_MAX_LENGTH]));
  });
});
