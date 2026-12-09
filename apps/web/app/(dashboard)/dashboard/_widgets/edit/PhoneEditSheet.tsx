"use client";

import * as React from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { SortableLines, useSortableLine } from "@/components/SortableLines";
import { MiniSwitch } from "@/app/(dashboard)/settings/_components/MiniSwitch";
import { widgetTitle as titleOf } from "../registry";
import { EditSheet } from "./EditSheet";

const btn =
  "flex h-11 w-11 items-center justify-center rounded-md text-navy/60 hover:text-navy disabled:opacity-30";

function Row({
  id,
  rank: [n, of],
  go: onMove,
  off: onShow,
}: {
  id: string;
  rank: [number, number];
  go: (to: number) => void;
  off: () => void;
}) {
  const { setNodeRef, style, handle } = useSortableLine(id);
  const t = titleOf(id);
  return (
    <li
      ref={setNodeRef}
      style={style}
      className="flex items-center gap-1 border-b border-surface-border py-1"
    >
      {handle}
      <span className="flex-1 text-sm text-navy">{t}</span>
      <button
        type="button"
        aria-label={`Move ${t} up`}
        disabled={n === 1}
        onClick={() => onMove(n - 2)}
        className={btn}
      >
        <ChevronUp className="h-4 w-4" aria-hidden />
      </button>
      <button
        type="button"
        aria-label={`Move ${t} down`}
        disabled={n === of}
        onClick={() => onMove(n)}
        className={btn}
      >
        <ChevronDown className="h-4 w-4" aria-hidden />
      </button>
      <MiniSwitch checked ariaLabel={`Show ${t}`} onToggle={onShow} />
    </li>
  );
}

/** Phone and tablet (below 1024): one list, reorder + Show switch, no widths. Reset and Done sit in the thumb zone. */
export function PhoneEditSheet({
  open,
  shown,
  hiddenAllowed,
  onMove,
  onShow,
  onHide,
  onReset,
  onCancel,
  onDone,
  canReset,
  saving,
  saveFailed,
}: {
  open: boolean;
  shown: string[];
  hiddenAllowed: string[];
  onMove: (id: string, to: number) => void;
  onShow: (id: string) => void;
  onHide: (id: string, title: string) => void;
  onReset: () => void;
  onCancel: () => void;
  onDone: () => void;
  canReset: boolean;
  saving: boolean;
  saveFailed: boolean;
}) {
  const lines = shown.map((id) => ({ id, label: titleOf(id) }));
  return (
    <EditSheet
      open={open}
      onClose={onCancel}
      title="Edit dashboard"
      side="bottom"
      opener={() => document.querySelector<HTMLElement>("[data-edit-open]")}
      footer={
        <>
          <Button
            variant="secondary"
            className="h-11"
            aria-disabled={canReset ? undefined : true}
            onClick={canReset ? onReset : undefined}
          >
            Reset
          </Button>
          <span className="flex-1" />
          <Button variant="secondary" className="h-11" onClick={onCancel}>
            Cancel
          </Button>
          <Button id="edit-done" className="h-11" onClick={onDone} loading={saving}>
            Done
          </Button>
        </>
      }
    >
      {saveFailed && (
        <p role="alert" className="mb-3 text-sm text-navy">
          Couldn&apos;t save your dashboard. Check your connection and try again.
        </p>
      )}
      {!canReset && <p className="mb-2 text-xs text-navy/60">Already using the default</p>}
      <SortableLines lines={lines} onMove={({ movedId, toIndex }) => onMove(movedId, toIndex)}>
        <ul>
          {shown.map((id, i) => (
            <Row
              key={id}
              id={id}
              rank={[i + 1, shown.length]}
              go={(to) => onMove(id, to)}
              off={() => onHide(id, titleOf(id))}
            />
          ))}
        </ul>
      </SortableLines>
      <ul>
        {hiddenAllowed.map((id) => (
          <li
            key={id}
            className="flex items-center gap-1 border-b border-surface-border py-1 pl-12"
          >
            <span className="flex-1 text-sm text-navy/60">{titleOf(id)}</span>
            <MiniSwitch
              checked={false}
              ariaLabel={`Show ${titleOf(id)}`}
              onToggle={() => onShow(id)}
            />
          </li>
        ))}
      </ul>
    </EditSheet>
  );
}
