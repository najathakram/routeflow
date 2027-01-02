"use client";

import * as React from "react";
import { ArrowDown, ArrowUp, Eye, EyeOff, Pin, PinOff } from "lucide-react";
import {
  NAV_LAYOUT_MAX_PINNED,
  NAV_LAYOUT_NEVER_HIDDEN,
  suggestInterfacePreset,
  type NavLayout,
  type NavPreset,
} from "@routeflow/types";
import { Button, Card, cn, useToast } from "@routeflow/ui/web";
import { useRecordLeaveGuard } from "@/components/record-kit/record-leave-guard";
import { SortableLines, useSortableLine, type LineMove } from "@/components/SortableLines";
import { useInterfaceSetup } from "@/lib/api/interface-preset";
import { useNavLayout, useUpdateNavLayout } from "@/lib/api/nav-layout";
import { InterfacePresetSheet } from "./InterfacePresetSheet";
import { buildOperatorNavIndex } from "../../_components/build-operator-nav";
import { applyNavLayout } from "../../_components/nav-layout";
import type { NavEntry } from "../../_components/nav-config";
import { useOperatorNavContext } from "../../_components/operator-nav-context";
import { UndoLastNavChange, navWriteErrorLine } from "./UndoLastNavChange";
import {
  DEFAULT_NAV_LAYOUT,
  applyNavPreset,
  PIN_CAP_LINE,
  editorRows,
  moveRow,
  navPresetOf,
  pinBlock,
  sameNavLayout,
  suggestNavPreset,
  togglePin,
  toggleHidden,
  type EditorLeaf,
  type EditorRow,
} from "../../_components/nav-layout-editor";

/**
 * W-1499 S2 (item 34 S2): Settings > Sidebar, where an admin arranges the business's menu. Drag a row (or use its up and
 * down buttons) to reorder the top level, pin up to 5 pages to a "Pinned" section, hide pages nobody uses. The preview
 * is the real sidebar pass (`applyNavLayout`) over the draft, so it shows an unsaved change exactly as Save will.
 *
 * DISPLAY ONLY: the layout never grants or removes access (the server and the route guards never read it, L-305), and
 * every viewer still sees only the pages their role and plan allow. One write path: PATCH /settings/nav-layout through
 * `useUpdateNavLayout`. Rows come from the menu BEFORE the layout, so a hidden page stays listed and can be shown again.
 */
export function SidebarEditor() {
  const navCtx = useOperatorNavContext();
  const savedQuery = useNavLayout();
  const update = useUpdateNavLayout();
  const { toast } = useToast();
  const [draft, setDraft] = React.useState<NavLayout | null>(null);
  const setup = useInterfaceSetup();
  const [setupOpen, setSetupOpen] = React.useState(false);

  const saved = savedQuery.data ?? DEFAULT_NAV_LAYOUT;
  const current = draft ?? saved;
  const dirty = draft !== null && !sameNavLayout(draft, saved);
  // An unsaved arrangement is never lost to a link, Back or a tab close without a question. The value is the draft
  // while dirty and null while clean, so Save (draft cleared), Discard or moving a row back leaves it clean.
  const leave = useRecordLeaveGuard({ what: "sidebar", ready: true, value: dirty ? draft : null });
  // The rows follow the draft's grouping (W-1500), so choosing a preset regroups the list and the preview at once.
  const preset = navPresetOf(current);
  const indexNav = React.useMemo(
    () =>
      navCtx
        ? buildOperatorNavIndex({ ...navCtx, navLayout: { ...DEFAULT_NAV_LAYOUT, preset } })
        : null,
    [navCtx, preset],
  );
  const rows = indexNav ? editorRows(indexNav, current.order) : null;
  const preview = React.useMemo(
    () => (indexNav ? applyNavLayout(indexNav, current) : []),
    [indexNav, current],
  );

  if (!navCtx) {
    return <p className="text-sm text-navy/70">The menu can be arranged from inside the app.</p>;
  }
  // A failed background re-read keeps the editor open on the copy already in hand.
  if (savedQuery.isError && !savedQuery.data) {
    return (
      <p role="alert" className="text-sm text-danger">
        We couldn&apos;t load the saved menu, so nothing can be changed right now. Reload the page
        to try again.
      </p>
    );
  }
  // Plan-gated pages are left out (no skeleton) until the plan answers, so wait for it too: a move saved from a half
  // menu would leave those entries out of `order`.
  const planPending = !navCtx.plan.resolved && !navCtx.plan.failed;
  if (savedQuery.isPending || planPending || !rows) {
    return (
      <p aria-busy="true" className="text-sm text-navy/60">
        Loading the menu…
      </p>
    );
  }

  const atDefault = sameNavLayout(current, DEFAULT_NAV_LAYOUT);
  const edit = (next: NavLayout) => setDraft(next);
  // W-2923: a move counts the rows "Invoices only" hides too, so Dispatch keeps its place for the way back.
  const allRows =
    editorRows(
      buildOperatorNavIndex({
        ...navCtx,
        invoicesOnly: false,
        navLayout: { ...DEFAULT_NAV_LAYOUT, preset },
      }),
      current.order,
    ) ?? rows;
  const move = (id: string, to: number) => {
    const at = allRows.findIndex((r) => r.id === rows[to]?.id);
    edit({ ...current, order: moveRow(allRows, current.order, id, at) });
  };
  const onDrag = ({ movedId, toIndex }: LineMove) => move(movedId, toIndex);

  const save = () =>
    update.mutate(current, {
      onSuccess: () => {
        setDraft(null);
        toast({
          title: "Sidebar saved.",
          description: "Everyone sees the new menu.",
          variant: "success",
        });
      },
      // SA-C: one fixed line; never the server's own message (B986). This line is the only toast: the hook opts out of
      // the app-wide one (R-2560), so every failure, not only a 409, must reach it.
      onError: (err) =>
        toast({
          title: navWriteErrorLine(err, "Couldn't save the sidebar. Try again."),
          variant: "error",
        }),
    });

  const atCap = current.pinned.length >= NAV_LAYOUT_MAX_PINNED;

  return (
    <div className="space-y-4">
      {leave.dialog}
      <p className="text-sm text-navy/70">
        Choose the menu order, pin up to {NAV_LAYOUT_MAX_PINNED} pages to the top, and hide pages
        your team doesn&apos;t use. Hiding a page only takes it out of the menu. It doesn&apos;t
        change who can open it.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          onClick={() => !dirty && !update.isPending && setSetupOpen(true)}
          aria-disabled={dirty || update.isPending || undefined}
          aria-describedby={dirty ? "start-setup-hint" : undefined}
        >
          Start from a setup
        </Button>
        {dirty && (
          <p id="start-setup-hint" className="text-xs text-navy/60">
            Save or discard your changes to choose a setup.
          </p>
        )}
      </div>
      <InterfacePresetSheet
        open={setupOpen}
        onClose={() => setSetupOpen(false)}
        setup={setup}
        suggested={suggestInterfacePreset({
          delivery: navCtx.routesAccess || navCtx.deliveryAccess,
          counter: navCtx.counterEnabled,
        })}
      />

      <PresetChooser
        value={preset}
        suggested={suggestNavPreset({
          delivery: navCtx.routesAccess || navCtx.deliveryAccess,
          counter: navCtx.counterEnabled,
        })}
        disabled={update.isPending}
        onChoose={(p) => edit(applyNavPreset(current, p))}
      />

      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_14rem]">
        <Card className="p-0">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
            <h3 className="text-sm font-semibold text-navy">Menu</h3>
            <p className="text-xs text-navy/60" aria-live="polite">
              {current.pinned.length} of {NAV_LAYOUT_MAX_PINNED} pinned
              {atCap && <span className="ml-2 text-navy/80">{PIN_CAP_LINE}</span>}
            </p>
          </div>
          {/* Locked while a save is in flight, so an edit made then is never wiped when the save lands. */}
          <SortableLines
            lines={rows.map((r) => ({ id: r.id, label: r.label }))}
            onMove={onDrag}
            enabled={!update.isPending}
          >
            <ul className="divide-y divide-line" aria-busy={update.isPending || undefined}>
              {rows.map((row, i) => (
                <EditorRowItem
                  key={row.id}
                  row={row}
                  index={i}
                  count={rows.length}
                  layout={current}
                  locked={update.isPending}
                  onMove={move}
                  onEdit={edit}
                />
              ))}
            </ul>
          </SortableLines>
        </Card>

        <Card className="h-fit p-3 md:sticky md:top-4">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-navy/60">
            Preview
          </h3>
          <MenuPreview nav={preview} />
        </Card>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={save} disabled={!dirty || update.isPending} loading={update.isPending}>
          Save
        </Button>
        {dirty && (
          <Button variant="ghost" onClick={() => setDraft(null)} disabled={update.isPending}>
            Discard changes
          </Button>
        )}
        <UndoLastNavChange update={update} unsaved={dirty} onUndone={() => setDraft(null)} />
        <Button
          variant="secondary"
          className="ml-auto"
          onClick={() => edit(DEFAULT_NAV_LAYOUT)}
          disabled={atDefault || update.isPending}
        >
          Reset to default
        </Button>
      </div>
    </div>
  );
}

/** W-1500 (item 35): the three groupings an admin can choose, each with a one-line description. */
const PRESET_OPTIONS: { id: NavPreset; label: string; desc: string }[] = [
  {
    id: "classic",
    label: "Classic",
    desc: "Orders, Dispatch, Warehouse and Finance (the original menu).",
  },
  {
    id: "sales-purchasing-finance",
    label: "Sales first",
    desc: "Sales, Purchasing, Warehouse and Finance. Customers sit under Sales.",
  },
  {
    id: "invoice-led",
    label: "Invoices first",
    desc: "Like Sales first, with Finance at the top, Invoices pinned and Statements under Sales.",
  },
];

/**
 * The grouping choice. Choosing one changes the draft only (the preview shows it); Save writes it. Invoice-led is
 * marked Suggested for a business with no delivery and no counter, never applied on its own (owner question 1).
 */
function PresetChooser({
  value,
  suggested,
  disabled,
  onChoose,
}: {
  value: NavPreset;
  suggested: NavPreset;
  disabled: boolean;
  onChoose: (p: NavPreset) => void;
}) {
  return (
    <fieldset disabled={disabled}>
      <legend className="mb-2 text-sm font-semibold text-navy">Grouping</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {PRESET_OPTIONS.map((o) => {
          const id = `nav-preset-${o.id}`;
          const checked = value === o.id;
          return (
            <div
              key={o.id}
              className={cn(
                "flex gap-2 rounded-lg border p-3",
                checked ? "border-brand-500 bg-brand-50" : "border-line bg-paper",
              )}
            >
              <input
                type="radio"
                id={id}
                name="nav-preset"
                className="mt-0.5 h-4 w-4 shrink-0 accent-brand-600"
                checked={checked}
                aria-describedby={`${id}-desc`}
                onChange={() => onChoose(o.id)}
              />
              <div className="min-w-0">
                <label htmlFor={id} className="text-sm font-medium text-navy">
                  {o.label}
                  {suggested === o.id && o.id !== "classic" && (
                    <span className="ml-2 rounded-full bg-brand-100 px-2 py-0.5 text-[11px] font-medium text-brand-700">
                      Suggested
                    </span>
                  )}
                </label>
                <p id={`${id}-desc`} className="mt-0.5 text-xs text-navy/60">
                  {o.desc}
                </p>
              </div>
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}

function EditorRowItem({
  row,
  index,
  count,
  layout,
  locked,
  onMove,
  onEdit,
}: {
  row: EditorRow;
  index: number;
  count: number;
  layout: NavLayout;
  locked: boolean;
  onMove: (id: string, to: number) => void;
  onEdit: (next: NavLayout) => void;
}) {
  const { setNodeRef, style, handle } = useSortableLine(row.id);
  return (
    <li ref={setNodeRef} style={style} className="bg-paper">
      <div className="flex items-center gap-1 px-2 py-1.5">
        {handle}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-navy">{row.label}</span>
        {!row.group && (
          <LeafControls leaf={row.leaves[0]} layout={layout} locked={locked} onEdit={onEdit} />
        )}
        <IconButton
          label={`Move ${row.label} up`}
          disabled={locked || index === 0}
          onClick={() => onMove(row.id, index - 1)}
        >
          <ArrowUp className="h-4 w-4" aria-hidden />
        </IconButton>
        <IconButton
          label={`Move ${row.label} down`}
          disabled={locked || index === count - 1}
          onClick={() => onMove(row.id, index + 1)}
        >
          <ArrowDown className="h-4 w-4" aria-hidden />
        </IconButton>
      </div>
      {row.group && (
        <ul className="pb-1.5 pl-12 pr-2">
          {row.leaves.map((leaf) => (
            <li key={leaf.href} className="flex items-center gap-1 py-0.5">
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-sm",
                  layout.hidden.includes(leaf.href) ? "text-navy/40 line-through" : "text-navy/80",
                )}
              >
                {leaf.label}
              </span>
              <LeafControls leaf={leaf} layout={layout} locked={locked} onEdit={onEdit} />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function LeafControls({
  leaf,
  layout,
  locked,
  onEdit,
}: {
  leaf: EditorLeaf;
  layout: NavLayout;
  locked: boolean;
  onEdit: (next: NavLayout) => void;
}) {
  const pinned = layout.pinned.includes(leaf.href);
  const hidden = layout.hidden.includes(leaf.href);
  const block = pinBlock(layout, leaf.href);
  return (
    <>
      {hidden && (
        <span className="mr-1 text-xs text-navy/50">
          Hidden<span className="sr-only">. Show this page to pin it.</span>
        </span>
      )}
      {/* One fixed name plus aria-pressed: "Pin Invoices, toggle button, pressed" reads once, never twice. */}
      <IconButton
        label={`Pin ${leaf.label}`}
        pressed={pinned}
        disabled={locked || block !== null}
        title={block ?? undefined}
        onClick={() => onEdit(togglePin(layout, leaf.href))}
      >
        {pinned ? (
          <PinOff className="h-4 w-4" aria-hidden />
        ) : (
          <Pin className="h-4 w-4" aria-hidden />
        )}
      </IconButton>
      {leaf.href === NAV_LAYOUT_NEVER_HIDDEN ? (
        // SA-C LOW: the reason is reachable by a screen reader too, not only a hover title
        <span className="h-9 w-9 shrink-0" title="Settings always stays in the menu.">
          <span className="sr-only">Settings always stays in the menu.</span>
        </span>
      ) : (
        <IconButton
          label={`${hidden ? "Show" : "Hide"} ${leaf.label}`}
          disabled={locked}
          onClick={() => onEdit(toggleHidden(layout, leaf.href))}
        >
          {hidden ? (
            <Eye className="h-4 w-4" aria-hidden />
          ) : (
            <EyeOff className="h-4 w-4" aria-hidden />
          )}
        </IconButton>
      )}
    </>
  );
}

function IconButton({
  label,
  pressed,
  disabled,
  title,
  onClick,
  children,
}: {
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-navy/50",
        "hover:bg-sunken hover:text-navy focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-500",
        "disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",
        pressed && "text-brand-600",
      )}
    >
      {children}
    </button>
  );
}

/** The sidebar as it will look: the real layout pass over the draft, every group open. */
function MenuPreview({ nav }: { nav: NavEntry[] }) {
  return (
    <nav aria-label="Menu preview">
      <ul className="space-y-1 text-sm">
        {nav.map((e) =>
          e.kind === "leaf" ? (
            <li
              key={e.href}
              data-testid="preview-top"
              data-label={e.label}
              className="flex items-center gap-2 text-navy"
            >
              <e.icon className="h-3.5 w-3.5 text-navy/50" aria-hidden />
              {e.label}
            </li>
          ) : e.kind === "group" ? (
            <li key={e.id} data-testid="preview-top" data-label={e.label}>
              <span className="flex items-center gap-2 font-medium text-navy">
                <e.icon className="h-3.5 w-3.5 text-navy/50" aria-hidden />
                {e.label}
              </span>
              <ul className="mt-0.5 space-y-0.5 pl-5 text-xs text-navy/70">
                {e.children.map((c) => (
                  <li key={c.href}>{c.label}</li>
                ))}
              </ul>
            </li>
          ) : null,
        )}
      </ul>
    </nav>
  );
}
