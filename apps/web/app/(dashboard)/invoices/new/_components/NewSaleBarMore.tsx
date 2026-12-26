import * as React from "react";
import { useReadOnlyGate } from "@/lib/read-only-gate";
import {
  OrdersMoreMenu,
  type OrdersMoreMenuItem,
} from "../../../orders/_components/OrdersMoreMenu";

/**
 * W-1870 PR-10 (A6): below `md` the New sale action bar is ONE row. Its secondary actions (Preview, Download, Save as
 * draft, Cancel) move into the shared "More actions" menu, each running the SAME handler as the button it mirrors
 * (those buttons carry `max-md:hidden`; nothing is removed). Same fold idea as the saved invoice's invoice-bar-fold.tsx.
 */
export interface BarAction {
  label: string;
  run: () => void;
  disabled?: boolean;
  /** A write: disabled while the workspace is read-only, like the WriteButton it mirrors. */
  write?: boolean;
  /** Why it is off, read out inside the menu (the bar's own line is hidden from assistive tech while it is open). */
  hint?: string;
}

export function NewSaleBarMore({
  actions,
  menuRef,
}: {
  actions: BarAction[];
  menuRef?: (el: HTMLElement | null) => void;
}) {
  const { readOnly } = useReadOnlyGate();
  const items: OrdersMoreMenuItem[] = actions.map((a) => ({
    label: a.label,
    onSelect: a.run,
    disabled: a.disabled || (a.write && readOnly),
    hint: a.hint,
  }));
  return (
    <div className="md:hidden">
      <OrdersMoreMenu items={items} contentRef={menuRef} />
    </div>
  );
}

type Slot = Pick<BarAction, "run" | "disabled" | "hint">;

/** New sale offers Cancel here (and an invoice-first Save draft, W-2627); Other charge also folds Preview, Download and Save as draft. */
export function newSaleBarActions(
  isSale: boolean,
  s: { preview: Slot; download: Slot; saveDraft: Slot; cancel: Slot; saleDraft?: Slot },
): BarAction[] {
  return [
    ...(isSale && s.saleDraft ? [{ label: "Save draft", write: true, ...s.saleDraft }] : []),
    ...(isSale
      ? []
      : [
          { label: "Preview", ...s.preview },
          { label: "Download", write: true, ...s.download },
          { label: "Save as draft", write: true, ...s.saveDraft },
        ]),
    { label: "Cancel", ...s.cancel },
  ];
}
