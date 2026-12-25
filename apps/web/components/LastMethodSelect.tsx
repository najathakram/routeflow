"use client";

import * as React from "react";
import {
  PAYMENT_METHOD_LABELS,
  SELECTABLE_PAYMENT_METHODS,
  type SelectablePaymentMethod,
} from "@/lib/payment-methods";
import { useStartingPaymentMethod } from "@/lib/hooks/useStartingPaymentMethod";

/** W-2957: the plain method select (all six methods) of a customer payment, starting on the customer's last method. */
export function LastMethodSelect({
  method,
  onMethodChange,
  customerId,
  settled,
  ...select
}: {
  method: SelectablePaymentMethod;
  onMethodChange: (m: SelectablePaymentMethod) => void;
  customerId: string;
  settled: boolean;
} & Pick<React.ComponentProps<"select">, "id" | "className">) {
  const { choose, chosen } = useStartingPaymentMethod({
    method,
    onMethodChange,
    customerId,
    settled,
  });
  return (
    <select
      {...select}
      {...chosen}
      value={method}
      onChange={(e) => {
        choose();
        onMethodChange(e.target.value as SelectablePaymentMethod);
      }}
    >
      {SELECTABLE_PAYMENT_METHODS.map((m) => (
        <option key={m} value={m}>
          {PAYMENT_METHOD_LABELS[m]}
        </option>
      ))}
    </select>
  );
}
