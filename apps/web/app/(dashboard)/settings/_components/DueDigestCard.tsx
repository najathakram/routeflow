"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import type { DueAlertOffsets } from "@routeflow/types";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { useDueDigestCadence, useSetDueDigestCadence } from "@/lib/api/due-digest-setting";
import { SettingsCardLoadState } from "./SettingsCardLoadState";

/**
 * W-2349. Settings hub card: when staff get the daily email of invoices coming due or late, one choice for the
 * whole business over the tenant policy `invoicing.dueAlertOffsets` (default off). A TENANT_ADMIN edits, anyone
 * else reads. Help text and toasts are fixed copy, never the server's text.
 */
export const DUE_DIGEST_COPY = {
  title: "Invoice due emails",
  help: "Staff get one email a day, in the morning your business time, and only on a day when an invoice matches. It goes to admins and to operators with Finance access. Each person can turn it off for themselves in Notifications.",
  readOnly: "Only a business admin can change this setting.",
  loadFailed: "Couldn't load the invoice due email setting.",
  saveFailed: "Couldn't save the invoice due email setting",
} as const;

const LABELS: Record<DueAlertOffsets, string> = {
  off: "Off",
  "due-day": "On the due day only",
  standard: "Standard: 3 days before, on the due day, then 1 and 7 days late",
};

const SAVED_TOAST: Record<DueAlertOffsets, string> = {
  off: "Invoice due emails are off.",
  "due-day": "Staff will get an email on the due day.",
  standard: "Staff will get the standard invoice due emails.",
};

const CHOICES = Object.keys(LABELS) as DueAlertOffsets[];

export function DueDigestCard({ canEdit }: { canEdit: boolean }) {
  const { toast } = useToast();
  const { current, isLoading, isError, refetch } = useDueDigestCadence();
  const save = useSetDueDigestCadence();

  function choose(next: DueAlertOffsets) {
    if (!canEdit || next === current) return;
    save.mutate(next, {
      onSuccess: () => toast({ variant: "success", title: SAVED_TOAST[next] }),
      onError: (err) =>
        ownedErrorToast(toast, err, () => ({
          variant: "error",
          title: DUE_DIGEST_COPY.saveFailed,
        })),
    });
  }

  return (
    <SettingsCardLoadState
      title={DUE_DIGEST_COPY.title}
      query={{ isLoading, isError, refetch }}
      ready={!!current}
      failedText={DUE_DIGEST_COPY.loadFailed}
    >
      <fieldset className="space-y-2" disabled={!canEdit || save.isPending}>
        <legend className="sr-only">{DUE_DIGEST_COPY.title}</legend>
        <p className="text-xs text-navy/55">{DUE_DIGEST_COPY.help}</p>
        {CHOICES.map((value) => (
          <label
            key={value}
            className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm text-navy"
          >
            <input
              type="radio"
              name="due-digest-cadence"
              value={value}
              checked={current === value}
              onChange={() => choose(value)}
            />
            <span>{LABELS[value]}</span>
          </label>
        ))}
        {!canEdit && <p className="text-xs text-navy/55">{DUE_DIGEST_COPY.readOnly}</p>}
      </fieldset>
    </SettingsCardLoadState>
  );
}
