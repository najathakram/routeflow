import * as React from "react";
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
}

export function NewSaleBarMore({ actions }: { actions: BarAction[] }) {
  const items: OrdersMoreMenuItem[] = actions.map((a) => ({
    label: a.label,
    onSelect: a.run,
    disabled: a.disabled,
  }));
  return (
    <div className="md:hidden">
      <OrdersMoreMenu items={items} />
    </div>
  );
}

type Slot = Pick<BarAction, "run" | "disabled">;

/** New sale offers only Cancel here; Other charge also folds Preview, Download and Save as draft. */
export function newSaleBarActions(
  isSale: boolean,
  s: { preview: Slot; download: Slot; saveDraft: Slot; cancel: Slot },
): BarAction[] {
  return [
    ...(isSale
      ? []
      : [
          { label: "Preview", ...s.preview },
          { label: "Download", ...s.download },
          { label: "Save as draft", ...s.saveDraft },
        ]),
    { label: "Cancel", ...s.cancel },
  ];
}
