import * as React from "react";
import { Pencil, Plus } from "lucide-react";
import { STICKY_ADD_BOTTOM, useAddBoxRoom } from "@/components/sticky-add";

const BUTTON = "flex items-center gap-1.5 text-sm font-medium transition-colors max-md:min-h-11";
type Props = { onAdd: (extra?: { charge: true }) => void; withCharge: boolean };

/** The page moves to the new row, so a double click's second press lands elsewhere: it must not take the cursor. */
const keepCursor = (e: MouseEvent) => e.detail > 1 && e.preventDefault();

/** W-4026: the add buttons stay on screen just above the Save bar; where the lines are locked they rest under them. */
export function AddLineRow({ onAdd, withCharge }: Props) {
  const ref = React.useRef<HTMLDivElement>(null);
  useAddBoxRoom(ref); // keeps messages off the buttons
  const add: Props["onAdd"] = (extra) => {
    document.addEventListener("mousedown", keepCursor, { once: true, capture: true });
    onAdd(extra);
  };
  return (
    <div
      ref={ref}
      className={`${STICKY_ADD_BOTTOM} flex flex-wrap items-center gap-x-4 gap-y-2 [fieldset:disabled_&]:static`}
    >
      <button onClick={() => add()} className={`${BUTTON} text-brand-500 hover:text-brand-600`}>
        <Plus className="h-4 w-4" />
        Add line item
      </button>
      {withCharge && (
        <button
          onClick={() => add({ charge: true })}
          className={`${BUTTON} text-navy/70 hover:text-navy`}
        >
          <Pencil className="h-4 w-4" />
          Add a charge
        </button>
      )}
    </div>
  );
}
