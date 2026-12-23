"use client";

import * as React from "react";
import { Columns3 } from "lucide-react";
import { Button, FloatingPanel } from "@routeflow/ui/web";
import type { ListKitColumn } from "./useListKit";

// Column choice with Reset (SA-1300 (a)). Lists hideable columns only: the record number or name,
// select and actions columns can never be hidden. Not shown below `md`, where lists are cards and a
// column choice would do nothing (K12), unless the list's cards follow the choice (`onPhone`).

export interface ColumnPickerProps {
  columns: readonly ListKitColumn[];
  hidden: readonly string[];
  onToggle: (id: string) => void;
  onReset: () => void;
  /** The sentence under the title, when the choice is not the person's own. */
  description?: string;
  /** Show the button on a phone too (the list's cards follow the choice). */
  onPhone?: boolean;
}

export function ColumnPicker({
  columns,
  hidden,
  onToggle,
  onReset,
  description = "Choose the columns this list shows. Your choice is kept for you only.",
  onPhone,
}: ColumnPickerProps) {
  const [open, setOpen] = React.useState(false);
  const [opener, setOpener] = React.useState<HTMLButtonElement | null>(null);
  const hideable = columns.filter((c) => c.hideable);
  if (hideable.length === 0) return null;

  return (
    <div
      className={onPhone ? "flex justify-end md:ml-auto" : "hidden md:inline-flex"}
      data-list-kit-columns
    >
      <Button
        ref={setOpener}
        variant="secondary"
        size="sm"
        className={onPhone ? "max-md:min-h-[44px]" : undefined}
        leftIcon={<Columns3 className="h-4 w-4" />}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        Columns
      </Button>
      <FloatingPanel
        open={open}
        onOpenChange={setOpen}
        anchor={opener}
        origin={opener}
        title="Columns"
        description={description}
        footer={
          <div className="flex items-center justify-between gap-2">
            <Button variant="ghost" size="sm" disabled={hidden.length === 0} onClick={onReset}>
              Reset to default
            </Button>
            <Button size="sm" onClick={() => setOpen(false)}>
              Done
            </Button>
          </div>
        }
      >
        <ul className="space-y-1">
          {hideable.map((col) => (
            <li key={col.id}>
              <label className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-navy hover:bg-surface-raised">
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-surface-border accent-brand-500"
                  checked={!hidden.includes(col.id)}
                  onChange={() => onToggle(col.id)}
                />
                {col.label}
              </label>
            </li>
          ))}
        </ul>
      </FloatingPanel>
    </div>
  );
}
