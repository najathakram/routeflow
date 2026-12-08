import * as React from "react";
import { Button } from "@routeflow/ui/web";
import { afterMenuCloses } from "@/lib/after-menu-closes";
import type { OrdersMoreMenuItem } from "../../../orders/_components/OrdersMoreMenu";

/**
 * W-1870 PR-5 (V8): below `lg` the saved invoice's action bar keeps Email invoice, Record payment and "...". The rest of
 * the plain buttons move into that menu, each running the SAME handler as the button it replaces; nothing is removed.
 * The controls that carry their own dialog (Update from order, Give credit, Packing slip, the preview switch) stay
 * mounted and open from `SHOW_OTHER_ACTIONS` ("More options"), which reveals them as a row under the bar.
 */
export const SHOW_OTHER_ACTIONS = "More options";
export const HIDE_OTHER_ACTIONS = "Fewer options"; // the way back once the row is open

export interface FoldContext {
  edit: { label: string; href: string } | null;
  canReminder: boolean;
  showRevert: boolean;
  showUnvoid: boolean;
  showAdjust: boolean;
  busy: { reminder: boolean; print: boolean; pdf: boolean; revert: boolean; unvoid: boolean };
  push: (href: string) => void;
  onReminder: () => void;
  onPrint: () => void;
  onPdf: () => void;
  onRevert: () => void;
  onUnvoid: () => void;
  onAdjust: () => void;
}

export function foldedBarItems(c: FoldContext): OrdersMoreMenuItem[] {
  const items: OrdersMoreMenuItem[] = [];
  const edit = c.edit;
  if (edit) items.push({ label: edit.label, onSelect: () => c.push(edit.href) });
  if (c.canReminder)
    items.push({ label: "Send reminder", onSelect: c.onReminder, disabled: c.busy.reminder });
  items.push({ label: "Print", onSelect: c.onPrint, disabled: c.busy.print });
  items.push({ label: "PDF", onSelect: c.onPdf, disabled: c.busy.pdf });
  if (c.showRevert)
    items.push({
      label: "Revert to draft",
      onSelect: afterMenuCloses(c.onRevert),
      disabled: c.busy.revert,
    });
  if (c.showUnvoid)
    items.push({ label: "Unvoid", onSelect: afterMenuCloses(c.onUnvoid), disabled: c.busy.unvoid });
  if (c.showAdjust) items.push({ label: "Adjust prices", onSelect: c.onAdjust });
  return items;
}

/**
 * A control with its own dialog or state. Folded, it stays mounted (a link that arrives opening its sheet still works)
 * and, once "More options" is chosen, joins the bar's own wrapping row (`contents`: no line of its own); unfolded it is the bar's own child (`display: contents`).
 */
export function OtherAction({
  folded,
  open,
  children,
}: {
  folded: boolean;
  open: boolean;
  children: React.ReactNode;
}) {
  if (!folded) return <>{children}</>;
  return (
    <div hidden={!open} className={open ? "contents" : "hidden"}>
      {children}
    </div>
  );
}

/** A plain secondary button of the bar (Print, PDF): one shape, so the two never read as copies of each other. */
export function BarButton({
  icon,
  onClick,
  loading,
  children,
}: {
  icon: React.ReactNode;
  onClick: () => void;
  loading?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Button size="sm" variant="secondary" leftIcon={icon} onClick={onClick} loading={loading}>
      {children}
    </Button>
  );
}

/** W-1870 r2: the T&C row is dropped when it only repeats the payment-terms label already shown (trimmed, any case). */
export function termsOnce(tc: string | null, label: string | null | undefined): string | null {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  return tc && label && same(tc, label) ? null : tc;
}
