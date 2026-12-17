"use client";

import * as React from "react";
import {
  INTERFACE_PRESETS,
  INTERFACE_PRESET_ROLE_SLOTS,
  interfacePresetById,
  type InterfacePresetId,
} from "@routeflow/types";
import { Button, Modal, cn } from "@routeflow/ui/web";
import {
  applyLine,
  setupNeedsRetry,
  undoLine,
  type InterfaceSetup,
} from "@/lib/api/interface-preset";
import { useNavLayout } from "@/lib/api/nav-layout";
import { useBelowBreakpoint } from "@/lib/hooks/useBelowBreakpoint";
import { planInterfacePreset } from "../../_components/interface-preset-plan";
import { DEFAULT_NAV_LAYOUT } from "../../_components/nav-layout-editor";
import { widgetTitle } from "../../dashboard/_widgets/registry";

const ROLE_SLOTS_BLANK = INTERFACE_PRESET_ROLE_SLOTS.map((roleScopeId) => ({
  roleScopeId,
  row: null,
}));

/** Plainer names for the preview only; the dashboard keeps its own widget titles. */
const PREVIEW_TITLE: Record<string, string> = { "ar-aging": "Unpaid invoices by age" };

function List({ heading, items }: { heading: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div>
      <h3 className="text-xs font-semibold uppercase tracking-wide text-navy/60">{heading}</h3>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-navy">
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * W-1501 P3: "Set up your screens". Four setups, one preview (menu order, pinned pages, what the dashboard shows first), one
 * Use this, and one Undo that reverses both halves. A setup only orders and pins, so nothing is taken away. The state lives
 * in `setup` (the owner of the sheet calls `useInterfaceSetup`), so the done line and Undo outlive closing the sheet. A bottom
 * sheet at phone width, a side sheet on desktop. The title is the dialog's title, not a page heading.
 */
export function InterfacePresetSheet({
  open,
  onClose,
  setup,
  suggested,
  returnFocusTo,
}: {
  open: boolean;
  onClose: () => void;
  setup: InterfaceSetup;
  suggested: InterfacePresetId;
  /** Where focus goes on closing when that element exists (the card's result line); else the trigger as usual. */
  returnFocusTo?: React.RefObject<HTMLElement | null>;
}) {
  const phone = useBelowBreakpoint("sm");
  const [picked, setPicked] = React.useState<InterfacePresetId>(suggested);
  const saved = useNavLayout().data;
  const { index, canOpen } = setup;
  const lineRef = React.useRef<HTMLParagraphElement>(null);
  // Each opening starts on the suggested setup, not on the one picked last time.
  React.useEffect(() => {
    if (open) setPicked(suggested);
  }, [open, suggested]);

  // Labels come from the one menu index the hook builds (group ids and page hrefs), never from raw ids.
  const preview = React.useMemo(() => {
    if (!index) return null;
    const plan = planInterfacePreset({
      presetId: picked,
      menu: saved ?? DEFAULT_NAV_LAYOUT,
      canOpen,
      roleDefaults: ROLE_SLOTS_BLANK,
    });
    const labelOf = new Map<string, string>();
    for (const e of index) {
      if (e.kind === "leaf") labelOf.set(e.href, e.label);
      if (e.kind === "group") {
        labelOf.set(e.id, e.label);
        e.children.forEach((c) => labelOf.set(c.href, c.label));
      }
    }
    return {
      order: plan.menu.order.flatMap((id) => labelOf.get(id) ?? []).slice(0, 5),
      pinned: plan.menu.pinned.flatMap((h) => labelOf.get(h) ?? []),
    };
  }, [index, saved, picked, canOpen]);

  const preset = interfacePresetById(picked);
  const line = setup.undone
    ? undoLine(setup.undone)
    : setup.result
      ? applyLine(setup.result)
      : null;
  const needsRetry = !!setup.result && !setup.undone && setupNeedsRetry(setup.result);
  // After a save or an Undo the answer is read out and focus rests on it, not on a control that just changed.
  React.useEffect(() => {
    if (line) lineRef.current?.focus();
  }, [line]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Set up your screens"
      description="Choose where to start. Nothing is hidden, and you can change anything afterwards."
      placement={phone ? "bottom" : "right"}
      onCloseAutoFocus={(e) => {
        const target = returnFocusTo?.current;
        if (!target) return;
        e.preventDefault();
        target.focus();
      }}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button
            onClick={() => void setup.apply(picked)}
            loading={setup.busy}
            disabled={setup.busy}
          >
            {needsRetry ? "Try again" : "Use this setup"}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <div role="radiogroup" aria-label="Setup" className="space-y-2">
          {INTERFACE_PRESETS.map((p) => {
            const id = `screen-setup-${p.id}`;
            const checked = picked === p.id;
            return (
              <label
                key={p.id}
                htmlFor={id}
                className={cn(
                  "flex min-h-[44px] cursor-pointer gap-2 rounded-lg border p-3",
                  checked ? "border-brand-500 bg-brand-50" : "border-line bg-paper",
                )}
              >
                <input
                  type="radio"
                  id={id}
                  name="screen-setup"
                  aria-label={p.name}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-brand-600"
                  checked={checked}
                  disabled={setup.busy}
                  onChange={() => {
                    setPicked(p.id);
                    setup.clear();
                  }}
                />
                <span>
                  <span className="block text-sm font-medium text-navy">
                    {p.name}
                    {p.id === suggested && (
                      <span className="ml-2 text-xs font-normal text-brand-700">Suggested</span>
                    )}
                  </span>
                  <span className="block text-xs text-navy/70">{p.blurb}</span>
                </span>
              </label>
            );
          })}
        </div>

        {preview && preset.id !== "standard" && (
          <div className="space-y-3 rounded-lg bg-surface-raised p-3">
            <List heading="Menu order" items={preview.order} />
            <List heading="Pinned at the top" items={preview.pinned} />
            <List
              heading="Dashboard shows first"
              items={preset.dashboardFirst.map((id) => PREVIEW_TITLE[id] ?? widgetTitle(id))}
            />
          </div>
        )}
        <p className="text-xs text-navy/70">
          Nothing is hidden. Your team&apos;s own dashboard layouts are kept. People on custom roles
          keep their own dashboard.
        </p>

        <div className="space-y-2">
          {line && (
            <p
              ref={lineRef}
              role="status"
              tabIndex={-1}
              className={cn("text-sm outline-none", needsRetry ? "text-danger" : "text-navy")}
            >
              {line}
            </p>
          )}
          {setup.canUndo && (
            <Button variant="secondary" onClick={() => void setup.undo()} disabled={setup.busy}>
              Undo screen setup
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
