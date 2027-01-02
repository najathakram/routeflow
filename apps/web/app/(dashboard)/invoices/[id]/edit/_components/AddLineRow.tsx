import * as React from "react";
import { Pencil, Plus } from "lucide-react";
import { STICKY_ADD_BOTTOM, useAddBoxRoom } from "@/components/sticky-add";

/** W-4026: the add buttons stay on screen just above the Save bar; where the lines are locked they rest under them. */
export function AddLineRow({
  onAdd,
  withCharge,
}: {
  onAdd: (extra?: { charge: true }) => void;
  withCharge: boolean;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  useAddBoxRoom(ref); // keeps messages off the buttons
  return (
    <div
      ref={ref}
      className={`${STICKY_ADD_BOTTOM} flex flex-wrap items-center gap-x-4 gap-y-2 [fieldset:disabled_&]:static`}
    >
      <button
        onClick={() => onAdd()}
        className="flex items-center gap-1.5 text-sm font-medium text-brand-500 hover:text-brand-600 transition-colors max-md:min-h-11"
      >
        <Plus className="h-4 w-4" />
        Add line item
      </button>
      {withCharge && (
        <button
          type="button"
          onClick={() => onAdd({ charge: true })}
          className="flex items-center gap-1.5 text-sm font-medium text-navy/70 hover:text-navy transition-colors max-md:min-h-11"
        >
          <Pencil className="h-4 w-4" />
          Add a charge
        </button>
      )}
    </div>
  );
}
