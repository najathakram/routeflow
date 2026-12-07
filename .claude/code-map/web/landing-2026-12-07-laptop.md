# Web landing, laptop lane 2026-12-07 (master `0ecc005dd`, PRs #5246, #5250)

Paths under `apps/web/` unless they start with another root. API half in `api/landing-2026-12-07-laptop.md`, shared types in `packages/landing-2026-12-07-laptop.md`. Facts read in the PR bodies and touched files. Trust the code over this note.

- **#5246 dashboard LayoutDoc, role default resolver, per-widget `mayUse` (W-1497 PR2; `85dbaa842b`).** No schema, no api write path, no persistence.
  - `app/(dashboard)/dashboard/_widgets/registry.tsx`: `DASHBOARD_WIDGETS` rows now carry a real `mayUse` instead of `always`: AR aging, Overdue invoices and Low stock follow the pinned permission of the endpoint each tile reads, through `tileMayUse` and `DASHBOARD_TILE_SOURCES` (packages note); `stat-cards` stays `always`. `_widgets/ctx.ts` gains `showRevenueFigure`, `showOverdueFigure`, `showLowStockFigure` (key figures that share a source with a panel use that panel's gate); `_widgets/StatCards.tsx` and `dashboard/page.tsx` build the principal from the counter gate's `deniedGroups` (loading groups hide the three gated tiles). `lib/api/counter-sale.ts` adds `permsFailed` (the permissions read failed: groups unknown for good, not loading).
  - Nothing reads or writes `SurfaceLayout` yet; `LayoutDoc` is the shape of its `doc`. The dashboard follows the pinned permission ahead of enforcement and ahead of the menu.

- **#5250 "Undo last change" on the sidebar editor (IF-7a 7a-2; `3f579769ff`).**
  - New `app/(dashboard)/settings/_components/UndoLastNavChange.tsx`: `UndoLastNavChange({ disabled })` button plus `NAV_CHANGED_COPY`, `NAV_BUSY_COPY`, `navWriteErrorLine(err, fallback)`. One click saves the earlier layout through the existing PATCH; disabled with no earlier layout, while the editor has unsaved changes, or while a save runs.
  - `lib/api/nav-layout.ts`: new `usePreviousNavLayout()` (GET `/settings/nav-layout/previous`), `PreviousNavLayout`, `NOTHING`; `useUpdateNavLayout` applies the undo. `SidebarEditor.tsx` mounts the button (import plus one element).
