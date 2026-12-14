"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { ALWAYS_ON_PAYMENT_METHOD, NO_DEFAULT_PAYMENT_METHOD } from "@routeflow/types";
import {
  PAYMENT_METHOD_LABELS,
  SELECTABLE_PAYMENT_METHODS,
  type SelectablePaymentMethod,
} from "@/lib/payment-methods";
import {
  usePaymentMethodsSetting,
  type PaymentMethodsChange,
  useSetPaymentMethodsSetting,
} from "@/lib/api/payment-methods-setting";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { SettingsCardLoadState } from "./SettingsCardLoadState";

/** Fixed copy, never the server's text. */
export const PAYMENT_METHODS_COPY = {
  title: "Payment methods",
  help: "Which methods staff can pick when they record or edit an invoice payment. A method you switch off is hidden there; payments already recorded keep theirs.",
  otherOn: "Other is always on",
  defaultLabel: "Payment forms start on",
  noDefault: "No preset (each form keeps its usual method)",
  readOnly: "Only an account admin can change this setting.",
  loadFailed: "Couldn't load the payment methods.",
  saveFailed: "Couldn't save the payment methods. Nothing was changed.",
  savePartial: "The methods were saved, but the starting method was not. Reload to check.",
  saved: "Payment methods saved",
} as const;

/**
 * Settings > Invoicing > Payment methods (W-1474). Which methods the staff payment forms offer, and the one they open
 * with: the tenant policies `invoicing.paymentMethods` and `invoicing.defaultPaymentMethod`. A TENANT_ADMIN edits (the
 * gate the policy write enforces); anyone else reads. Saves on each change.
 */
export function PaymentMethodsCard({ canEdit }: { canEdit: boolean }) {
  const { toast } = useToast();
  const { setting, isLoading, isError, refetch } = usePaymentMethodsSetting();
  const save = useSetPaymentMethodsSetting();

  function change(c: PaymentMethodsChange) {
    if (!canEdit) return;
    save.mutate(c, {
      onSuccess: () => toast({ variant: "success", title: PAYMENT_METHODS_COPY.saved }),
      onError: (err) =>
        ownedErrorToast(toast, err, () => ({
          variant: "error",
          title: (err as { partial?: boolean }).partial
            ? PAYMENT_METHODS_COPY.savePartial
            : PAYMENT_METHODS_COPY.saveFailed,
        })),
    });
  }

  // While a save runs, show what was chosen, not the old value.
  const pending = save.isPending ? save.variables : undefined;
  const on = (pending?.methods ?? setting?.methods ?? []) as SelectablePaymentMethod[];
  const dflt = pending?.defaultMethod ?? setting?.defaultMethod ?? NO_DEFAULT_PAYMENT_METHOD;
  const toggle = (m: SelectablePaymentMethod) => {
    const next = on.includes(m) ? on.filter((x) => x !== m) : [...on, m];
    // Only the list is written, plus the default when it was just switched off (back to "none").
    const dropsDefault =
      dflt !== NO_DEFAULT_PAYMENT_METHOD && !next.includes(dflt as SelectablePaymentMethod);
    change({
      methods: next,
      ...(dropsDefault ? { defaultMethod: NO_DEFAULT_PAYMENT_METHOD } : {}),
    });
  };

  return (
    <SettingsCardLoadState
      title={PAYMENT_METHODS_COPY.title}
      query={{ isLoading, isError, refetch }}
      ready={!!setting}
      failedText={PAYMENT_METHODS_COPY.loadFailed}
    >
      <fieldset className="space-y-1" disabled={!canEdit || save.isPending}>
        <legend className="sr-only">{PAYMENT_METHODS_COPY.title}</legend>
        <p className="text-xs text-navy/55">{PAYMENT_METHODS_COPY.help}</p>
        {!canEdit && <p className="text-xs text-navy/55">{PAYMENT_METHODS_COPY.readOnly}</p>}
        {SELECTABLE_PAYMENT_METHODS.map((m) => (
          <label
            key={m}
            className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm text-navy"
          >
            <input
              type="checkbox"
              checked={on.includes(m)}
              disabled={m === ALWAYS_ON_PAYMENT_METHOD}
              onChange={() => toggle(m)}
            />
            <span>{PAYMENT_METHOD_LABELS[m]}</span>
            {m === ALWAYS_ON_PAYMENT_METHOD && (
              <span className="text-xs text-navy/55">{PAYMENT_METHODS_COPY.otherOn}</span>
            )}
          </label>
        ))}
        <label className="block pt-2 text-sm font-medium text-navy">
          {PAYMENT_METHODS_COPY.defaultLabel}
          <select
            value={dflt}
            onChange={(e) => change({ defaultMethod: e.target.value })}
            className="mt-1 h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm font-normal text-navy"
          >
            <option value={NO_DEFAULT_PAYMENT_METHOD}>{PAYMENT_METHODS_COPY.noDefault}</option>
            {on.map((m) => (
              <option key={m} value={m}>
                {PAYMENT_METHOD_LABELS[m]}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
    </SettingsCardLoadState>
  );
}
