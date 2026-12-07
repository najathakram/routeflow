"use client";

import * as React from "react";
import {
  PAYMENT_METHOD_LABELS,
  paymentMethodChoices,
  type PaymentCheckFields,
  type SelectablePaymentMethod,
} from "@/lib/payment-methods";
import { usePaymentMethods } from "@/lib/api/payment-methods";

const fieldCls =
  "h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500";
const labelCls = "mb-1.5 block text-sm font-medium text-navy";

/**
 * W-1474 R4w PR-1: the method select of every staff payment form. Lists the business's enabled methods (plus the
 * payment's own `storedMethod` on an edit), and, for Check on a form that passes `check`, the check number, bank and
 * check date. Advisory: the server still accepts any method (owner box 2). Returns a fragment of grid cells.
 */
export function PaymentMethodPicker({
  method,
  onMethodChange,
  storedMethod,
  check,
  onCheckChange,
  applyDefault = false,
}: {
  method: SelectablePaymentMethod;
  onMethodChange: (m: SelectablePaymentMethod) => void;
  storedMethod?: string | null;
  check?: PaymentCheckFields;
  onCheckChange?: (c: PaymentCheckFields) => void;
  /** A NEW payment preselects the business's default method once it loads, unless the person already chose. */
  applyDefault?: boolean;
}) {
  const resolved = usePaymentMethods();
  const choices = paymentMethodChoices(resolved, storedMethod ?? method);
  const chosen = React.useRef(false);
  const { defaultMethod } = resolved;
  React.useEffect(() => {
    if (applyDefault && defaultMethod && !chosen.current) {
      chosen.current = true;
      onMethodChange(defaultMethod);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the default arrives, never on a re-render
  }, [applyDefault, defaultMethod]);
  const set = (k: keyof PaymentCheckFields) => (e: React.ChangeEvent<HTMLInputElement>) =>
    onCheckChange?.({ ...check, [k]: e.target.value });
  return (
    <>
      <div>
        <label htmlFor="payment-method-picker" className={labelCls}>
          Payment method *
        </label>
        <select
          id="payment-method-picker"
          value={method}
          onChange={(e) => {
            chosen.current = true;
            onMethodChange(e.target.value as SelectablePaymentMethod);
          }}
          className={fieldCls}
        >
          {choices.map((m) => (
            <option key={m} value={m}>
              {PAYMENT_METHOD_LABELS[m]}
            </option>
          ))}
        </select>
      </div>
      {method === "CHECK" && check && onCheckChange && (
        <>
          <div>
            <label htmlFor="payment-check-number" className={labelCls}>
              Check number
            </label>
            <input
              id="payment-check-number"
              type="text"
              maxLength={64}
              value={check.checkNumber ?? ""}
              onChange={set("checkNumber")}
              className={fieldCls}
            />
          </div>
          <div>
            <label htmlFor="payment-check-bank" className={labelCls}>
              Bank
            </label>
            <input
              id="payment-check-bank"
              type="text"
              maxLength={120}
              value={check.bankName ?? ""}
              onChange={set("bankName")}
              className={fieldCls}
            />
          </div>
          <div>
            <label htmlFor="payment-check-date" className={labelCls}>
              Check date
            </label>
            <input
              id="payment-check-date"
              type="date"
              value={check.checkDate ?? ""}
              onChange={set("checkDate")}
              className={fieldCls}
            />
          </div>
        </>
      )}
    </>
  );
}
