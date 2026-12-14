"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { ALWAYS_ON_PAYMENT_METHOD, NO_DEFAULT_PAYMENT_METHOD } from "@routeflow/types";
import { PAYMENT_METHOD_LABELS, SELECTABLE_PAYMENT_METHODS } from "@/lib/payment-methods";
import {
  usePaymentMethodsSetting,
  useSetPaymentMethodsSetting,
} from "@/lib/api/payment-methods-setting";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { SettingsCardLoadState } from "./SettingsCardLoadState";

/** Fixed copy, never the server's text. */
export const PAYMENT_METHODS_COPY = {
  title: "Payment methods",
  help: "The methods staff see when they record a payment. A method you switch off is hidden on the forms; payments already recorded keep theirs.",
  otherOn: "Other is always on",
  defaultLabel: "Opens with",
  noDefault: "No default (each form opens as it does today)",
  readOnly: "Only a business admin can change this setting.",
  loadFailed: "Couldn't load the payment methods.",
  saveFailed: "Couldn't save the payment methods",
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

  function change(methods: string[], defaultMethod: string) {
    if (!canEdit) return;
    save.mutate(
      { methods, defaultMethod },
      {
        onSuccess: () => toast({ variant: "success", title: PAYMENT_METHODS_COPY.saved }),
        onError: (err) =>
          ownedErrorToast(toast, err, () => ({
            variant: "error",
            title: PAYMENT_METHODS_COPY.saveFailed,
          })),
      },
    );
  }

  const on = setting?.methods ?? [];
  const dflt = setting?.defaultMethod ?? NO_DEFAULT_PAYMENT_METHOD;
  const toggle = (m: string) => {
    const next = on.includes(m as never) ? on.filter((x) => x !== m) : [...on, m];
    // A default that is switched off goes back to "none" in the same save.
    change(next, next.includes(dflt as never) ? dflt : NO_DEFAULT_PAYMENT_METHOD);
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
            onChange={(e) => change(on, e.target.value)}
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
        {!canEdit && <p className="text-xs text-navy/55">{PAYMENT_METHODS_COPY.readOnly}</p>}
      </fieldset>
    </SettingsCardLoadState>
  );
}
