/**
 * W-1474 R3: the web method list, labels and bank-date label are the shared file's
 * (packages/types/payment-method-copy.ts), re-exported, never a local copy. The payment-form files the A5 rewrite
 * owns (CustomerRecordPaymentModal, the invoice page) keep their local label until that PR.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as shared from "@routeflow/types";
import {
  BANK_DATE_LABEL,
  PAYMENT_METHOD_LABELS,
  SELECTABLE_PAYMENT_METHODS,
  resolvePaymentMethods,
} from "./payment-methods";

describe("W-1474 R3: the web method lists and labels are the shared file's", () => {
  it("are the same objects as @routeflow/types exports", () => {
    expect(SELECTABLE_PAYMENT_METHODS).toBe(shared.SELECTABLE_PAYMENT_METHODS);
    expect(PAYMENT_METHOD_LABELS).toBe(shared.PAYMENT_METHOD_LABELS);
    expect(BANK_DATE_LABEL).toBe(shared.BANK_DATE_LABEL);
    expect(resolvePaymentMethods).toBe(shared.resolvePaymentMethods);
  });

  it("the web lib declares no list or label literal of its own", () => {
    const src = fs.readFileSync(path.join(__dirname, "payment-methods.ts"), "utf8");
    expect(src).not.toMatch(/const SELECTABLE_PAYMENT_METHODS\s*=/);
    expect(src).not.toMatch(/const PAYMENT_METHOD_LABELS\s*[:=]/);
    expect(src).not.toMatch(/const BANK_DATE_LABEL\s*=/);
  });

  it("the finance payments page reads the shared bank-date label", () => {
    const page = fs.readFileSync(
      path.join(__dirname, "..", "app", "(dashboard)", "finance", "payments", "page.tsx"),
      "utf8",
    );
    expect(page).not.toMatch(/const BANK_DATE_LABEL\s*=/);
  });
});
