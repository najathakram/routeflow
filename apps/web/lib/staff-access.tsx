"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@routeflow/ui/web";
import { API_ERROR_CODES, type MyPermissions, type StaffAccess } from "@routeflow/types";
import { useAuth } from "./auth-context";
import { useMyPermissions, usePermissionDeniedWatcher } from "./api/my-permissions";

/**
 * W-3531: the two ready-made accesses for invoicing staff. The server decides on every request; this only decides what
 * to draw and which reads not to send. Every sentence is in `STAFF_ACCESS_COPY`, so a wording change is one edit.
 */
export const STAFF_ACCESS_COPY = {
  heading: "Access",
  choices: {
    EVERYTHING: {
      label: "Everything",
      detail: "Works as staff do today.",
    },
    INVOICES_ONLY: {
      label: "Invoices only",
      detail:
        "Makes and sends invoices, looks up products, adds customers. Sees whether an invoice is paid. Amounts paid or owed are only on the printed invoice.",
    },
    INVOICES_AND_PAYMENTS: {
      label: "Invoices and payments",
      detail:
        "The same, and records payments on an invoice. Sees what was paid and is owed on each invoice.",
    },
  } satisfies Record<StaffAccess, { label: string; detail: string }>,
  limitedNote:
    "Sees all invoices and all customers with their phone and address. Can't correct a finished invoice or a payment. Not included: customer balances, customer credit balances, refunds, costs, reports, price changes, settings and other people. Works in the browser.",
  closedPage: "This isn't part of your access.",
  askAdmin: "Ask your admin if you need it.",
  changed: "Your admin changed your access.",
  fixedDay: "Only an admin can set another day.",
  goToInvoices: "Go to invoices",
  couldNotLoad: (what: string) => `This ${what} couldn't load.`,
  notFound: (what: string) => `${what[0].toUpperCase()}${what.slice(1)} not found.`,
  paymentsByAdmin: "Payments are recorded by your admin.",
  needChange: "Need a change? Ask your admin.",
  noEmail: "No email on file. Ask your admin to add one.",
  discountGone: "The discount on this line was removed.",
  pickProduct: (line: number) => `Line ${line}: pick a product from the list, or remove it.`,
  noCharge: (line: string) =>
    `“${line}” is a charge. Ask your admin to add it, or remove this line.`,
  wrongAmount: "Wrong amount? Ask your admin to correct it.",
  moreThanOwed: (owed: string) => `This is more than the ${owed} owed.`,
  kept: (paid: string, rest: string) =>
    `Payment of ${paid} recorded. ${rest} is kept as credit for this customer.`,
} as const;

export const ACCESS_CHANGED_TOAST = {
  id: "access-changed",
  title: STAFF_ACCESS_COPY.changed,
  variant: "info",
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

/** The longest a page waits for the first answer. */
const LONGEST_WAIT_MS = 5_000;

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
  // An open tab learns of a change from the first refusal it meets.
  usePermissionDeniedWatcher(API_ERROR_CODES.ACCESS_NOT_INCLUDED);
  usePermissionDeniedWatcher(API_ERROR_CODES.ACCESS_FIELD_NOT_INCLUDED);
  // The wait is over for this person at the first answer, the first failure or the time limit, and never comes back: a
  // later read must not take down a page with typed text. Until an answer says otherwise the server refuses.
  const over = React.useRef<string | undefined>(undefined);
  const [late, setLate] = React.useState<string>();
  if (perms.data || perms.failureCount > 0) over.current = user?.id;
  const waiting = isOperator && user?.id !== over.current && user?.id !== late;
  React.useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setLate(user?.id), LONGEST_WAIT_MS);
    return () => clearTimeout(timer);
  }, [waiting, user?.id]);
  // Said when two answers for the same person differ; after a failed first read there is nothing to compare with.
  const { toast, dismiss } = useToast();
  const qc = useQueryClient();
  const known = React.useRef<{ id?: string; access: StaffAccess }>(undefined);
  React.useEffect(() => {
    if (!isOperator || !perms.data) return;
    const now = { id: user?.id, access: perms.data.access ?? "EVERYTHING" };
    const before = known.current;
    known.current = now;
    if (before?.id !== now.id || before?.access === now.access) return;
    dismiss(ACCESS_CHANGED_TOAST.id);
    toast(ACCESS_CHANGED_TOAST);
    // An open invoice carries the amounts of the access it was read with; a read on its way is not sent twice.
    void qc.invalidateQueries({ queryKey: ["invoices"] }, { cancelRefetch: false });
  }, [isOperator, perms.data, user?.id, toast, dismiss, qc]);
  if (waiting) return <>{pending}</>;
  return <StaffAccessContext.Provider value={value}>{children}</StaffAccessContext.Provider>;
}

/** Limits what is under it without a read (tests). */
export const StaffAccessValue = StaffAccessContext.Provider;
