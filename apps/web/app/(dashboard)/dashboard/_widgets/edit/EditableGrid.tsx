"use client";

import * as React from "react";
import { DndContext, closestCenter, type Announcements, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, rectSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronLeft, ChevronRight, GripVertical, Minus } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import type { SurfacePrincipal } from "@routeflow/types";
import { useReorderSensors } from "@/components/SortableLines";
import { indexKeyboardCoordinates, isIntermediate } from "./grid-keys";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import type { DashboardWidgetCtx } from "../ctx";
import {
  DASHBOARD_WIDGETS,
  DashboardWidgetSlot,
  widgetTitle as titleOf,
  type PermsState,
} from "../registry";

const bandOf = (id: string) => DASHBOARD_WIDGETS.find((w) => w.id === id)?.band ?? "full";

function Card({
  id,
  at: [n, of],
  act: { onMove: move, onHide: hide },
  wait,
  children,
}: {
  id: string;
  /** The role's default is still being read: nothing here changes the draft yet. */
  wait: boolean;
  /** Position and count, 1-based. */
  at: [number, number];
  act: {
    onMove: (id: string, to: number) => void;
    onHide: (id: string, title: string) => void;
  };
  children: React.ReactNode;
}) {
  const onMove = (to: number) => move(id, to);
  const onHide = () => hide(id, titleOf(id));
  const reduced = useReducedMotion();
  const s = useSortable({ id });
  const title = titleOf(id);
  const btn =
    "flex h-11 w-11 items-center justify-center rounded-md text-navy/60 hover:text-navy disabled:opacity-30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-500 max-sm:h-11";
  return (
    <div
      ref={s.setNodeRef}
      style={{
        transform: CSS.Transform.toString(
          s.isDragging && s.transform && !reduced
            ? { ...s.transform, scaleX: 1.02, scaleY: 1.02 }
            : s.transform,
        ),
        transition: reduced ? undefined : (s.transition ?? undefined),
      }}
      data-card-index={n - 1}
      data-card-id={id}
      className={cn(
        "relative rounded-lg outline-dashed outline-1 outline-navy/25",
        bandOf(id) === "full" && "lg:col-span-2",
        s.isDragging && "z-10 opacity-95 shadow-xl",
      )}
    >
      <div className="flex items-center gap-1 border-b border-dashed border-navy/20 px-1">
        <button
          type="button"
          ref={s.setActivatorNodeRef}
          {...s.attributes}
          {...s.listeners}
          disabled={wait}
          aria-label={`Reorder ${title}, position ${n} of ${of}`}
          className={cn(btn, "cursor-grab touch-none")}
        >
          <GripVertical className="h-4 w-4" aria-hidden />
        </button>
        <span className="flex-1 text-xs font-medium text-navy/70">{title}</span>
        <button
          type="button"
          aria-label={`Move ${title} earlier`}
          disabled={wait || n === 1}
          onClick={() => onMove(n - 2)}
          className={btn}
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
        </button>
        <button
          type="button"
          aria-label={`Move ${title} later`}
          disabled={wait || n === of}
          onClick={() => onMove(n)}
          className={btn}
        >
          <ChevronRight className="h-4 w-4" aria-hidden />
        </button>
        <button
          type="button"
          aria-label={`Hide ${title}`}
          disabled={wait}
          onClick={onHide}
          className={btn}
        >
          <Minus className="h-4 w-4" aria-hidden />
        </button>
      </div>
      <div className="pointer-events-none select-none p-1" aria-hidden="true">
        {children}
      </div>
    </div>
  );
}

/** Desktop edit grid (1024+): drag by the handle, or Space + arrows, or the visible Move earlier / later buttons. */
export function EditableGrid({
  ids,
  ctx,
  principal,
  permsState,
  onMove,
  onHide,
  wait = false,
}: {
  ids: string[];
  ctx: DashboardWidgetCtx;
  principal: SurfacePrincipal;
  permsState: PermsState;
  onMove: (id: string, to: number) => void;
  onHide: (id: string, title: string) => void;
  wait?: boolean;
}) {
  // The slot the last arrow key headed for: dnd-kit can report cards on the way first, and only this one is announced.
  const intended = React.useRef<string | null>(null);
  const [edgeSaid, setEdgeSaid] = React.useState("");
  const keys = React.useMemo(
    () =>
      indexKeyboardCoordinates(ids, {
        target: (id) => {
          intended.current = id;
          setEdgeSaid("");
        },
        // the same words twice change nothing in the page, so a screen reader would stay silent: alternate a trailing space
        edge: (m) => setEdgeSaid((p) => (p === m ? `${m} ` : m)),
      }),
    [ids],
  );
  const sensors = useReorderSensors(keys);
  // Hide: focus goes to the next card's Hide, else the previous one's, else Add widget (never body).
  const afterHide = React.useRef<string | null>(null);
  const hideAndKeepFocus = (id: string, title: string) => {
    const i = ids.indexOf(id);
    afterHide.current = ids[i + 1] ?? ids[i - 1] ?? "";
    onHide(id, title);
  };
  React.useEffect(() => {
    const want = afterHide.current;
    if (want === null) return;
    afterHide.current = null;
    const next = want
      ? document.querySelector<HTMLElement>(`[data-card-id="${want}"] button[aria-label^="Hide "]`)
      : Array.from(document.querySelectorAll<HTMLElement>("button")).find(
          (b) => b.textContent?.trim() === "Add widget",
        );
    next?.focus();
  }, [ids]);
  const pos = (id: unknown) => ({
    t: titleOf(String(id)),
    n: ids.indexOf(String(id)) + 1,
  });
  const moved = React.useRef(false);
  const announcements: Announcements = {
    onDragStart: ({ active }) => {
      moved.current = false;
      intended.current = null;
      return `Picked up ${pos(active.id).t}, position ${pos(active.id).n} of ${ids.length}`;
    },
    // dnd-kit reports the card's own slot once, the moment it is picked up: that is not a move and must not replace
    // "Picked up". After that, over-self (back at the start slot) is a real move and is announced.
    onDragOver: ({ active, over }) => {
      if (!over) return undefined;
      if (isIntermediate(intended.current, String(over.id))) return undefined;
      intended.current = null;
      if (over.id === active.id && !moved.current) {
        moved.current = true;
        return undefined;
      }
      moved.current = true;
      return `Moved to position ${pos(over.id).n} of ${ids.length}`;
    },
    onDragEnd: ({ active, over }) =>
      `${pos(active.id).t} dropped at position ${pos(over?.id ?? active.id).n} of ${ids.length}`,
    onDragCancel: ({ active }) =>
      `${pos(active.id).t} cancelled, back to position ${pos(active.id).n}`,
  };
  const end = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) onMove(String(active.id), ids.indexOf(String(over.id)));
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={end}
      accessibility={{ announcements, restoreFocus: false }}
    >
      <SortableContext items={ids} strategy={rectSortingStrategy}>
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {ids.map((id, i) => (
            <Card
              key={id}
              id={id}
              at={[i + 1, ids.length]}
              wait={wait}
              act={{ onMove, onHide: hideAndKeepFocus }}
            >
              <DashboardWidgetSlot
                id={id}
                ctx={ctx}
                principal={principal}
                permsState={permsState}
              />
            </Card>
          ))}
        </div>
      </SortableContext>
      <div id="grid-edge-live" role="status" aria-live="assertive" className="sr-only">
        {edgeSaid}
      </div>
    </DndContext>
  );
}
