"use client";

import * as React from "react";
import {
  CHECK_BANK_MAX_LENGTH,
  CHECK_NUMBER_MAX_LENGTH,
  PAYMENT_METHOD_LABELS,
  newPaymentMethod,
  paymentMethodChoices,
  type PaymentCheckFields,
  type SelectablePaymentMethod,
} from "@/lib/payment-methods";
import { usePaymentMethods } from "@/lib/api/payment-methods";

const fieldCls =
  "h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500";
const labelCls = "mb-1.5 block text-sm font-medium text-navy";

/** A check's fields as the body carries them: blank to undefined. The server owns every rule about them. */
export function checkFieldsOf(check: PaymentCheckFields | undefined): PaymentCheckFields {
  const t = (v?: string) => v?.trim() || undefined;
  return {
    checkNumber: t(check?.checkNumber),
    bankName: t(check?.bankName),
    checkDate: t(check?.checkDate),
  };
}

/**
 * W-1474 R4w PR-1: the method select of every staff payment form. Lists the business's enabled methods (plus the
 * payment's own `storedMethod` on an edit or "record again"), and, for Check on a form that passes `check`, the check
 * number, bank and check date. A form that shows these hides its Reference field for Check (the number IS the
 * reference). Advisory: the server still accepts any method (owner box 2).
 * `applyDefault` (a NEW payment): once the list is known, the form moves from its own starting method to the
 * business's default, else the first enabled method, unless the person has chosen. Returns a fragment of grid cells.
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
  applyDefault?: boolean;
}) {
  const id = React.useId();
  const resolved = usePaymentMethods();
  const choices = paymentMethodChoices(resolved, storedMethod);
  const chosen = React.useRef(false);
  const target = newPaymentMethod(resolved, method);
  React.useEffect(() => {
    // Not a one-shot: a parent that resets the form on open runs after this mounts, and must not win over the default.
    if (applyDefault && resolved.ready && !chosen.current && method !== target)
      onMethodChange(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onMethodChange is the parent's setter
  }, [applyDefault, resolved.ready, target, method]);
  const set = (k: keyof PaymentCheckFields) => (e: React.ChangeEvent<HTMLInputElement>) =>
    onCheckChange?.({ ...check, [k]: e.target.value });
  return (
    <>
      <div>
        <label htmlFor={`${id}-method`} className={labelCls}>
          Payment method *
        </label>
        <select
          id={`${id}-method`}
          aria-required="true"
          value={method}
          onChange={(e) => {
            chosen.current = true;
            const next = e.target.value as SelectablePaymentMethod;
            if (next !== "CHECK" && check && Object.keys(check).length > 0) onCheckChange?.({});
            onMethodChange(next);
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
            <label htmlFor={`${id}-number`} className={labelCls}>
              Check number
            </label>
            <input
              id={`${id}-number`}
              type="text"
              maxLength={CHECK_NUMBER_MAX_LENGTH}
              value={check.checkNumber ?? ""}
              onChange={set("checkNumber")}
              className={fieldCls}
            />
          </div>
          <div>
            <label htmlFor={`${id}-bank`} className={labelCls}>
              Bank
            </label>
            <input
              id={`${id}-bank`}
              type="text"
              maxLength={CHECK_BANK_MAX_LENGTH}
              value={check.bankName ?? ""}
              onChange={set("bankName")}
              className={fieldCls}
            />
          </div>
          <div>
            <label htmlFor={`${id}-date`} className={labelCls}>
              Check date
            </label>
            <input
              id={`${id}-date`}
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
