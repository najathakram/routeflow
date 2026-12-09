"use client";

import * as React from "react";
import {
  DndContext,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type DropAnimation,
} from "@dnd-kit/core";
import {
  SortableContext,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronLeft, ChevronRight, GripVertical, Minus } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import type { SurfacePrincipal } from "@routeflow/types";
import { NonTouchPointerSensor, ScanSafeKeyboardSensor } from "@/components/SortableLines";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import type { DashboardWidgetCtx } from "../ctx";
import { DASHBOARD_WIDGETS, DashboardWidgetSlot, type PermsState } from "../registry";

const titleOf = (id: string) => DASHBOARD_WIDGETS.find((w) => w.id === id)?.title ?? id;
const bandOf = (id: string) => DASHBOARD_WIDGETS.find((w) => w.id === id)?.band ?? "full";

/** Drop settles in 250 ms with no overshoot (a reorder is not a flick); under reduced motion there is none. */
export const dropAnimationFor = (reduced: boolean): DropAnimation | null =>
  reduced ? null : { duration: 250, easing: "var(--ease-settle)" };

const KEYS = { start: ["Space"], end: ["Space"], cancel: ["Escape"] };

function Card({
  id,
  n,
  of,
  onMove,
  onHide,
  children,
}: {
  id: string;
  n: number;
  of: number;
  onMove: (to: number) => void;
  onHide: () => void;
  children: React.ReactNode;
}) {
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
        transition: reduced ? undefined : "transform 200ms var(--ease-settle)",
      }}
      data-card-index={n - 1}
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
          aria-label={`Reorder ${title}, position ${n} of ${of}`}
          className={cn(btn, "cursor-grab touch-none")}
        >
          <GripVertical className="h-4 w-4" aria-hidden />
        </button>
        <span className="flex-1 text-xs font-medium text-navy/70">{title}</span>
        <button
          type="button"
          aria-label={`Move ${title} earlier`}
          disabled={n === 1}
          onClick={() => onMove(n - 2)}
          className={btn}
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
        </button>
        <button
          type="button"
          aria-label={`Move ${title} later`}
          disabled={n === of}
          onClick={() => onMove(n)}
          className={btn}
        >
          <ChevronRight className="h-4 w-4" aria-hidden />
        </button>
        <button type="button" aria-label={`Hide ${title}`} onClick={onHide} className={btn}>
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
}: {
  ids: string[];
  ctx: DashboardWidgetCtx;
  principal: SurfacePrincipal;
  permsState: PermsState;
  onMove: (id: string, to: number) => void;
  onHide: (id: string, title: string) => void;
}) {
  const reduced = useReducedMotion();
  const sensors = useSensors(
    useSensor(NonTouchPointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 5 } }),
    useSensor(ScanSafeKeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: KEYS,
    }),
  );
  const pos = (id: unknown) => ({
    t: titleOf(String(id)),
    n: ids.indexOf(String(id)) + 1,
    m: ids.length,
  });
  const announcements: Announcements = {
    onDragStart: ({ active }) =>
      `Picked up ${pos(active.id).t}, position ${pos(active.id).n} of ${ids.length}`,
    onDragOver: ({ over }) =>
      over ? `Moved to position ${pos(over.id).n} of ${ids.length}` : undefined,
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
        <div
          className="grid grid-cols-1 gap-6 lg:grid-cols-2"
          data-drop={dropAnimationFor(reduced) ? "settle" : "none"}
        >
          {ids.map((id, i) => (
            <Card
              key={id}
              id={id}
              n={i + 1}
              of={ids.length}
              onMove={(to) => onMove(id, to)}
              onHide={() => onHide(id, titleOf(id))}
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
    </DndContext>
  );
}
