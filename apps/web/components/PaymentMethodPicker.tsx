"use client";

import * as React from "react";
import {
  CHECK_BANK_MAX_LENGTH,
  CHECK_NUMBER_MAX_LENGTH,
  PAYMENT_METHOD_LABELS,
  paymentMethodChoices,
  type PaymentCheckFields,
  type SelectablePaymentMethod,
} from "@/lib/payment-methods";
import { useStartingPaymentMethod } from "@/lib/hooks/useStartingPaymentMethod";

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
 * `applyDefault` (a NEW payment): the form opens on `customerId`'s last method (W-2957), else the business's default,
 * else its own starting method, until the person has chosen (`settled`: a reference is typed). Returns grid cells.
 */
export function PaymentMethodPicker({
  method,
  onMethodChange,
  storedMethod,
  check,
  onCheckChange,
  applyDefault = false,
  customerId,
  settled,
}: {
  method: SelectablePaymentMethod;
  onMethodChange: (m: SelectablePaymentMethod) => void;
  storedMethod?: string | null;
  check?: PaymentCheckFields;
  onCheckChange?: (c: PaymentCheckFields) => void;
  applyDefault?: boolean;
  customerId?: string;
  settled?: boolean;
}) {
  const id = React.useId();
  const { business, choose, chosen } = useStartingPaymentMethod({
    method,
    onMethodChange,
    customerId,
    businessDefault: true,
    settled,
    off: !applyDefault,
  });
  const choices = paymentMethodChoices(business, storedMethod);
  const set = (k: keyof PaymentCheckFields) => (e: React.ChangeEvent<HTMLInputElement>) => {
    choose(); // a typed check detail keeps Check
    onCheckChange?.({ ...check, [k]: e.target.value });
  };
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
          {...chosen}
          onChange={(e) => {
            choose();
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
