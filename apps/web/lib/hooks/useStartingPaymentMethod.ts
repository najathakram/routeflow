import * as React from "react";
import { newPaymentMethod, type SelectablePaymentMethod } from "@/lib/payment-methods";
import { useLastPaymentMethod, usePaymentMethods } from "@/lib/api/payment-methods";

/**
 * The first choice of a new payment form: the customer's last method (W-2957), else what the form starts on today (its
 * own method, or with `businessDefault` the business's default / first enabled one, W-1474). An answer that comes late
 * moves the form only while the person has not chosen: spread `chosen` on the select (opening the list counts, since
 * keeping the shown method fires no change), and pass `settled` once a reference is typed for the shown method or it is
 * being saved: from then on it is chosen, also when the reference is cleared or the save fails.
 */
export function useStartingPaymentMethod({
  method,
  onMethodChange,
  customerId,
  businessDefault = false,
  settled = false,
  off = false,
}: {
  method: SelectablePaymentMethod;
  onMethodChange: (m: SelectablePaymentMethod) => void;
  customerId?: string;
  businessDefault?: boolean;
  settled?: boolean;
  /** An edit, or a form that carries a chosen method: never moves. */
  off?: boolean;
}) {
  const business = usePaymentMethods();
  const last = useLastPaymentMethod(off ? undefined : customerId);
  const picked = React.useRef(false);
  const stale = React.useRef(settled); // a reopened form still holds the last one's reference until its reset runs
  const start = React.useRef(method); // the form's own starting method
  const kept = React.useRef(false); // kept by a typed reference or a save, not picked by hand
  const seen = React.useRef(method);
  // a business that switched the shown method off: the select cannot show it, so it moves even when settled
  const shown = !businessDefault || business.methods.includes(method);
  React.useEffect(() => {
    if (off) return;
    // Not a one-shot: a parent that resets the form on open runs after this mounts. What it sets is the new start.
    if (method !== seen.current) {
      seen.current = start.current = method;
      kept.current = false;
      stale.current = settled;
    }
    if (!settled) stale.current = false;
    else if (!stale.current) kept.current = true;
    if ((picked.current || kept.current) && shown) return;
    const today =
      businessDefault && business.ready ? newPaymentMethod(business, start.current) : start.current;
    const target = last ?? today;
    if (method === target) return;
    seen.current = target;
    onMethodChange(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onMethodChange is the parent's setter; `business` is new each render, its parts are listed
  }, [off, last, method, settled, shown, businessDefault, business.ready, business.defaultMethod]);
  const choose = () => {
    picked.current = true;
  };
  return {
    business,
    choose,
    chosen: {
      onPointerDown: choose,
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.key !== "Tab" && e.key !== "Shift" && e.key !== "Escape") choose();
      },
    },
  };
}
