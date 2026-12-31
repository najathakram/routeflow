"use client";

import * as React from "react";
import { AnchoredList } from "@/components/AnchoredList";
import { useDismissOnLeave } from "@/lib/use-dismiss-on-leave";
import { useListboxNav } from "@/lib/use-listbox-nav";

/**
 * A search field in a window with its results in an {@link AnchoredList}, so the window's scroll body cannot clip them
 * (W-2975). Arrow keys and Enter pick, Escape and Tab close the list. The Modal passes `closeListFirst`.
 */
export function SearchPickList<T extends { id: string }>({
  label,
  items,
  ready,
  empty,
  onPick,
  onValueChange,
  renderRow,
  rowClassName,
  icon,
  ...input
}: {
  /** Names the list for a screen reader. */
  label: string;
  items: T[];
  /** The search has something to show. */
  ready: boolean;
  /** Words for no match; without them an empty list stays shut. */
  empty?: string;
  onPick: (item: T) => void;
  value: string;
  onValueChange: (value: string) => void;
  renderRow: (item: T) => React.ReactNode;
  rowClassName: string;
  icon?: React.ReactNode;
  placeholder: string;
  className: string;
}) {
  const [open, setOpen] = React.useState(false);
  const anchorRef = React.useRef<HTMLDivElement>(null);
  const show = open && ready && (items.length > 0 || !!empty);
  const nav = useListboxNav({
    items,
    open: show,
    onPick,
    onClose: () => setOpen(false),
    resetKey: input.value,
    idPrefix: React.useId(),
  });
  const leave = useDismissOnLeave(setOpen);
  React.useEffect(() => {
    document.getElementById(nav.optionId(nav.highlight))?.scrollIntoView?.({ block: "nearest" });
  }, [nav.highlight]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div ref={anchorRef} className="relative">
      {icon}
      <input
        type="search"
        {...input}
        onChange={(e) => {
          onValueChange(e.target.value);
          setOpen(true);
        }}
        onClick={() => setOpen(true)}
        onBlur={leave.inputProps.onBlur}
        onKeyDown={(e) => {
          leave.inputProps.onKeyDown(e); // Tab closes
          if (e.key === "ArrowDown") setOpen(true);
          nav.onKeyDown(e);
        }}
        {...nav.inputProps}
      />
      <AnchoredList anchorRef={anchorRef} open={show} maxHeight={360}>
        <div {...leave.listProps}>
          <ul id={nav.listId} role="listbox" aria-label={label}>
            {items.length === 0 && (
              <li role="status" className="px-3 py-2 text-sm text-navy/70">
                {empty}
              </li>
            )}
            {items.map((item, i) => (
              <li
                key={item.id}
                role="option"
                id={nav.optionId(i)}
                aria-selected={i === nav.highlight}
                className="aria-selected:bg-surface-raised"
              >
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={() => onPick(item)}
                  className={rowClassName}
                >
                  {renderRow(item)}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </AnchoredList>
    </div>
  );
}
