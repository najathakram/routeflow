"use client";

import * as React from "react";
import type { MyPermissions, StaffAccess } from "@routeflow/types";
import { useAuth } from "./auth-context";
import { useMyPermissions } from "./api/my-permissions";

/**
 * W-3531: the two ready-made accesses for invoicing staff. The server decides on every request; this only decides what
 * to draw and which reads not to send. Every sentence is in `STAFF_ACCESS_COPY`, so a wording change is one edit.
 */
export const STAFF_ACCESS_COPY = {
  heading: "Access",
  choices: {
    EVERYTHING: {
      label: "Everything",
      detail: "Everything on your plan, except what you switch off.",
    },
    INVOICES_ONLY: {
      label: "Invoices only",
      detail:
        "Makes and sends invoices, looks up products, adds customers. Doesn't see what was paid or is owed.",
    },
    INVOICES_AND_PAYMENTS: {
      label: "Invoices and payments",
      detail:
        "The same, and records payments on an invoice. Sees what was paid and is owed on each invoice.",
    },
  } satisfies Record<StaffAccess, { label: string; detail: string }>,
  limitedNote:
    "Sees all invoices. Not included: customer balances, credits, refunds, costs, reports, price changes, settings and other people. Works in the browser.",
  closedPage: "This isn't part of your access.",
  goToInvoices: "Go to invoices",
  paymentsByAdmin: "Payments are recorded by your admin.",
  needChange: "Need a change? Ask your admin.",
  wrongAmount: "Wrong amount? Ask your admin to correct it.",
  kept: (paid: string, rest: string) =>
    `Payment of ${paid} recorded. ${rest} is kept as credit for this customer.`,
} as const;

interface StaffAccessState {
  /** One of the two invoicing accesses: only invoices, customers and products are open. */
  limited: boolean;
  mayRecordPayments: boolean;
}

const EVERYTHING: StaffAccessState = { limited: false, mayRecordPayments: false };
const StaffAccessContext = React.createContext<StaffAccessState>(EVERYTHING);

export const staffAccessOf = (
  perms: Pick<MyPermissions, "access"> | undefined,
): StaffAccessState => ({
  limited: perms?.access === "INVOICES_ONLY" || perms?.access === "INVOICES_AND_PAYMENTS",
  mayRecordPayments: perms?.access === "INVOICES_AND_PAYMENTS",
});

/** Outside the provider (the till window, a component on its own) nothing is limited: the server still refuses. */
export const useStaffAccess = (): StaffAccessState => React.useContext(StaffAccessContext);

/** Mounted once, in the dashboard's sign-in guard: the only read of the access. */
export function StaffAccessProvider({
  children,
  pending,
}: {
  children: React.ReactNode;
  /** Drawn while an operator's first answer is on its way, so the full menu never flashes. */
  pending: React.ReactNode;
}) {
  const { user } = useAuth();
  const isOperator = user?.role === "OPERATOR";
  const perms = useMyPermissions(user?.id, { enabled: isOperator });
  const access = isOperator ? perms.data?.access : undefined;
  const value = React.useMemo(() => staffAccessOf({ access }), [access]);
  // A failing read stops waiting at its first failure: the page opens as before and the server refuses.
  if (isOperator && perms.isLoading && perms.failureCount === 0) return <>{pending}</>;
  return <StaffAccessContext.Provider value={value}>{children}</StaffAccessContext.Provider>;
}

/** Limits what is under it without a read (tests). */
export const StaffAccessValue = StaffAccessContext.Provider;
