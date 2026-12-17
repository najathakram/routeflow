"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import type { StatementGrouping } from "@routeflow/types";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import {
  useSetStatementGrouping,
  useStatementGrouping,
} from "@/lib/api/statement-grouping-setting";
import { SettingsCardLoadState } from "./SettingsCardLoadState";

/**
 * Settings -> Statements. How a customer statement groups its invoices, one choice for the whole
 * business over the tenant policy `invoicing.statementGrouping`. A TENANT_ADMIN edits, anyone else
 * reads. The values on offer are the registry's, narrowed to the ones with words below (a new
 * grouping needs one label). Help text and toasts are fixed copy, never the server's text.
 */
export const STATEMENT_GROUPING_COPY = {
  title: "Statement grouping",
  help: "How the invoices on a customer's statement are grouped. This applies to every customer.",
  readOnly: "Only a business admin can change this setting.",
  loadFailed: "Couldn't load the statement grouping setting.",
  saveFailed: "Couldn't save the statement grouping setting",
} as const;

export const SAVED_TOAST: Record<StatementGrouping, string> = {
  status: "Statements now group by status.",
  aging: "Statements now group by days late.",
};

const LABELS: Record<StatementGrouping, string> = {
  status: "By status: Unpaid, Partly paid, Paid",
  aging: "By days late: current, then how many days past due",
};

export function StatementGroupingCard({ canEdit }: { canEdit: boolean }) {
  const { toast } = useToast();
  const { view, isLoading, isError, refetch } = useStatementGrouping();
  const save = useSetStatementGrouping();

  function choose(next: StatementGrouping) {
    if (!canEdit || next === view?.current) return;
    save.mutate(next, {
      onSuccess: () => toast({ variant: "success", title: SAVED_TOAST[next] }),
      onError: (err) =>
        ownedErrorToast(toast, err, () => ({
          variant: "error",
          title: STATEMENT_GROUPING_COPY.saveFailed,
        })),
    });
  }

  return (
    <SettingsCardLoadState
      title={STATEMENT_GROUPING_COPY.title}
      query={{ isLoading, isError, refetch }}
      ready={!!view}
      failedText={STATEMENT_GROUPING_COPY.loadFailed}
    >
      <fieldset className="space-y-2" disabled={!canEdit || save.isPending}>
        <legend className="sr-only">{STATEMENT_GROUPING_COPY.title}</legend>
        <p className="text-xs text-navy/55">{STATEMENT_GROUPING_COPY.help}</p>
        {view?.options.map((value) => (
          <label
            key={value}
            className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm text-navy"
          >
            <input
              type="radio"
              name="statement-grouping"
              value={value}
              checked={view.current === value}
              onChange={() => choose(value)}
            />
            <span>{LABELS[value]}</span>
          </label>
        ))}
        {!canEdit && <p className="text-xs text-navy/55">{STATEMENT_GROUPING_COPY.readOnly}</p>}
      </fieldset>
    </SettingsCardLoadState>
  );
}
