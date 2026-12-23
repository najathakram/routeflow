import * as React from "react";
import { effectiveDepositPercent } from "@routeflow/pricing";

type DepositCustomer = { id: string; defaultDepositPercent?: number | string | null } | null;

/**
 * The new-invoice page's deposit schedule (Tier 1: a percent of the total due by its own date; standalone invoices
 * only, CreateSaleDto has no deposit fields). C-3 (owner box 2 = A): picking a customer prefills the customer's
 * deposit, else the business default (the same fold the server applies when the field is left empty), due on the
 * issue date. Once per customer pick (and default), never over a deposit staff touched; a prefilled deposit follows
 * the issue date. A deposit staff touched and left empty posts `depositPercent: null`, so the server leaves it off.
 */
export function useDefaultDeposit(
  customer: DepositCustomer,
  tenantDefault: number | string | null | undefined,
  issueDate: string,
) {
  const [open, setOpen] = React.useState(false);
  const [percent, setPercent] = React.useState<number | null>(null);
  const [dueDate, setDueDate] = React.useState("");
  const touched = React.useRef(false);
  const untouchedFor = React.useRef<string | null>(null); // the restored customer's id
  const seedKey = React.useRef<string | null>(null);

  React.useEffect(() => {
    if (!customer || touched.current) return;
    const pct = effectiveDepositPercent(customer.defaultDepositPercent, tenantDefault);
    const key = `${customer.id}|${pct}`;
    if (seedKey.current === key) return;
    seedKey.current = key;
    setOpen(pct != null);
    setPercent(pct);
    setDueDate(pct != null ? issueDate : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customer, tenantDefault]);

  // Also when the tenant's day resolves after the pick.
  React.useEffect(() => {
    if (!touched.current && percent != null && issueDate) setDueDate(issueDate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issueDate]);

  const touch =
    <T>(set: (v: T) => void) =>
    (v: T) => {
      touched.current = true;
      untouchedFor.current = null;
      set(v);
    };

  return {
    depositOpen: open,
    depositPercent: percent,
    depositDueDate: dueDate,
    setDepositPercent: touch(setPercent),
    setDepositDueDate: touch(setDueDate),
    setDepositOpen: touch(setOpen),
    removeDeposit: () => {
      touched.current = true;
      untouchedFor.current = null;
      setOpen(false);
      setPercent(null);
      setDueDate("");
    },
    /** A restored draft keeps its own deposit, cleared or not (no prefill over it once it has a customer). */
    restoreDeposit: (
      s: {
        depositOpen: boolean;
        depositPercent: number | null;
        depositDueDate: string;
        depositCleared?: boolean;
        submitKey?: string;
      },
      customerId: string | undefined,
    ) => {
      touched.current = !!customerId;
      // W-2762: its request may be saved already, so an empty deposit nobody took off stays unsent, as the first time.
      // Only for this customer: another one's default would be added by the server, unseen.
      untouchedFor.current = (s.submitKey && !s.depositCleared && customerId) || null;
      setOpen(s.depositOpen);
      setPercent(s.depositPercent);
      setDueDate(s.depositDueDate);
    },
    /** All-or-nothing: only a complete deposit is sent; a touched-then-empty one is sent as null. */
    depositPayload: (): { depositPercent?: number | null; depositDueDate?: string } =>
      open && percent != null && percent > 0 && dueDate
        ? { depositPercent: percent, depositDueDate: dueDate }
        : touched.current && untouchedFor.current !== customer?.id
          ? { depositPercent: null }
          : {},
  };
}
