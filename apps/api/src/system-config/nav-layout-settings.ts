import { BadRequestException, Logger } from "@nestjs/common";
import type { NavLayout, NavPreset } from "@routeflow/types";
import type { SystemConfigService } from "./system-config.service";

/**
 * The per-tenant sidebar layout (SA-1209): the key, the limit, the tolerant reader and the shape check.
 *
 * The API never value-imports `@routeflow/types` (L-261), so the two constants are literals here, pinned equal to
 * `packages/types/api/nav-layout.ts` by `nav-layout-settings.spec.ts`. Display only: nothing here is a permission.
 */
export const NAV_LAYOUT_CONFIG_KEY = "settings.navLayout";
export const NAV_LAYOUT_MAX_PINNED = 5;
/** W-1500: the menu presets (missing = classic), pinned equal to packages/types by nav-layout-settings.spec.ts. */
export const NAV_PRESET_VALUES: readonly NavPreset[] = [
  "classic",
  "sales-purchasing-finance",
  "invoice-led",
];
const isPreset = (v: unknown): v is NavPreset =>
  typeof v === "string" && (NAV_PRESET_VALUES as readonly string[]).includes(v);
/** The Settings leaf is never hidden: the reader drops it from `hidden` (SA-1209 section 2). */
const NEVER_HIDDEN = "/settings";

export function defaultNavLayout(): NavLayout {
  return { pinned: [], order: [], hidden: [] };
}

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** One leading "/", not "//" (a protocol-relative or empty path is not a menu href). */
const isHref = (v: string): boolean => v.startsWith("/") && !v.startsWith("//");

/** The three lists, plus `preset` exactly as given (checked by the writer, filtered by the reader). */
type RawLayout = { pinned: string[]; order: string[]; hidden: string[]; preset?: unknown };
function shapeOf(v: unknown): RawLayout | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const { pinned, order, hidden } = v as Record<string, unknown>;
  if (!isStringArray(pinned) || !isStringArray(order) || !isStringArray(hidden)) return null;
  return "preset" in v
    ? { pinned, order, hidden, preset: (v as Record<string, unknown>).preset }
    : { pinned, order, hidden };
}

/** Never throws: a missing, corrupt or wrong-shaped value is the default layout. Duplicates collapse; `/settings` is not hideable. */
export function parseNavLayoutSettings(raw: string | null | undefined): NavLayout {
  if (!raw) return defaultNavLayout();
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return defaultNavLayout();
  }
  const v = shapeOf(json);
  if (!v) return defaultNavLayout();
  return {
    pinned: [...new Set(v.pinned.filter(isHref))].slice(0, NAV_LAYOUT_MAX_PINNED),
    order: [...new Set(v.order)],
    hidden: [...new Set(v.hidden.filter(isHref))].filter((h) => h !== NEVER_HIDDEN),
    // W-1500: a known preset is kept; anything else reads as classic (no key).
    ...(isPreset(v.preset) ? { preset: v.preset } : {}),
  };
}

/** The writer's shape check, and only the shape: three arrays of strings, `pinned` at most 5, every href one leading "/", an optional known preset. Else 400. */
export function validateNavLayoutInput(raw: unknown): NavLayout {
  const v = shapeOf(raw);
  if (!v) {
    throw new BadRequestException(
      "navLayout must be an object with three lists of text: pinned, order and hidden",
    );
  }
  if (v.pinned.length > NAV_LAYOUT_MAX_PINNED) {
    throw new BadRequestException(`navLayout.pinned holds at most ${NAV_LAYOUT_MAX_PINNED} pages`);
  }
  if (![...v.pinned, ...v.hidden].every(isHref)) {
    throw new BadRequestException(
      "navLayout pinned and hidden entries must be page paths such as /invoices",
    );
  }
  if ("preset" in v && !isPreset(v.preset)) {
    throw new BadRequestException(
      `navLayout.preset must be one of: ${NAV_PRESET_VALUES.join(", ")}`,
    );
  }
  const { pinned, order, hidden } = v;
  return "preset" in v
    ? { pinned, order, hidden, preset: v.preset as NavPreset }
    : { pinned, order, hidden };
}

// ── W-1499 S1 (item 34 S1): the ONE writer of the layout, audited ─────────────────────────────────────────
// The PATCH and (later) the W-1501 presets both call this, so the shape check and the audit row never fork.

export interface NavLayoutWriteDeps {
  /**
   * The tenant-scoped config store: it refuses a write with no tenant. Typed by the service's name so the SA-1102
   * caller census sees and classifies this writer's read and write (R-567).
   */
  svc: Pick<SystemConfigService, "get" | "set">;
  auditLog: { create(args: { data: Record<string, unknown> }): Promise<unknown> };
}

export interface NavLayoutActor {
  tenantId: string;
  userId: string | null;
  /** The platform admin who really acted, under impersonation. */
  impersonatedBy?: string | null;
}

/**
 * Validate (a 400 before anything is read or written), store, then write one audit row with the layout before and
 * after. The audit write never fails the save (the AuditService rule): a failure is logged and the save stands.
 */
export async function writeNavLayout(
  deps: NavLayoutWriteDeps,
  raw: unknown,
  actor: NavLayoutActor,
): Promise<NavLayout> {
  const layout = validateNavLayoutInput(raw);
  const before = parseNavLayoutSettings(await deps.svc.get(NAV_LAYOUT_CONFIG_KEY));
  const stored = JSON.stringify(layout);
  await deps.svc.set(NAV_LAYOUT_CONFIG_KEY, stored);
  const after = parseNavLayoutSettings(stored);
  const reset = after.pinned.length === 0 && after.order.length === 0 && after.hidden.length === 0;
  try {
    await deps.auditLog.create({
      data: {
        tenantId: actor.tenantId,
        userId: actor.userId,
        // Audit action names, not config keys (so no `const`: the settings-registry scan reads those as keys).
        action: reset ? "settings.navLayout.reset" : "settings.navLayout.update",
        entityType: "SystemConfig",
        entityId: NAV_LAYOUT_CONFIG_KEY,
        impersonatedBy: actor.impersonatedBy ?? null,
        meta: { before, after },
      },
    });
  } catch (err: unknown) {
    // R-567 LOW: name the tenant and the failure (the code when there is one, else the message), so it can be found
    const e = err as { code?: unknown; message?: unknown } | null;
    const why =
      typeof e?.code === "string" || typeof e?.code === "number"
        ? String(e.code)
        : typeof e?.message === "string"
          ? e.message
          : "unknown error";
    new Logger("writeNavLayout").error(
      `Failed to write the sidebar layout audit row for tenant ${actor.tenantId}: ${why}`,
    );
  }
  return after;
}

// ── IF-7a 7a-2: "Undo last change" reads the layout the latest save replaced ──────────────────────────────────

export interface NavLayoutHistoryDeps {
  // `any` args: PrismaService's generic delegate and the spec's fake both fit (as configuredTaxRatePercent does)
  auditLog: { findFirst(args: any): Promise<{ meta?: unknown } | null> };
}

/**
 * The `meta.before` of this tenant's newest `settings.navLayout.*` audit row (update or reset), in the reader's shape,
 * or null when there is no row or its `before` is not a layout (the audit write is best effort, so a save may have
 * left none). Read only: applying it is a normal save through `writeNavLayout`, which checks it again.
 */
export async function readPreviousNavLayout(
  deps: NavLayoutHistoryDeps,
  tenantId: string,
): Promise<NavLayout | null> {
  const row = await deps.auditLog.findFirst({
    where: {
      tenantId,
      entityType: "SystemConfig",
      entityId: NAV_LAYOUT_CONFIG_KEY,
      action: { startsWith: "settings.navLayout." },
    },
    orderBy: { createdAt: "desc" },
    select: { meta: true },
  });
  const meta = row?.meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const before = shapeOf((meta as Record<string, unknown>).before);
  return before ? parseNavLayoutSettings(JSON.stringify(before)) : null;
}
