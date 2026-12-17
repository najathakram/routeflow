import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { NavLayout, NavPreset } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockTimeoutError, withAdvisoryLock } from "../common/db-locks";
import type { PrismaService } from "../prisma/prisma.service";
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

/** `undoOf` on the body: the audit row id an undo claims to reverse. Absent is null; present must be text. */
function undoOfOf(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || !("undoOf" in raw)) return null;
  const v = (raw as { undoOf: unknown }).undoOf;
  if (typeof v !== "string" || v === "") throw new BadRequestException("undoOf must be a row id");
  return v;
}

/**
 * W-1501 `expected` on the body: the menu the caller read before it saved. Absent is null (today's behaviour); present
 * must be a layout (else 400). Read through the tolerant reader so it compares like the stored value.
 */
function expectedOf(raw: unknown): NavLayout | null {
  if (!raw || typeof raw !== "object" || !("expected" in raw)) return null;
  const v = (raw as { expected: unknown }).expected;
  if (!shapeOf(v)) throw new BadRequestException("expected must be a menu layout");
  return parseNavLayoutSettings(JSON.stringify(v));
}

/** A missing preset and `classic` are the same menu. */
const withoutClassic = (l: NavLayout): NavLayout => {
  const { preset, ...rest } = l;
  return preset && preset !== "classic" ? l : rest;
};

// ── W-1499 S1 (item 34 S1): the ONE writer of the layout, audited ─────────────────────────────────────────
// The PATCH and (later) the W-1501 presets both call this, so the shape check and the audit row never fork.

export interface NavLayoutWriteDeps {
  /**
   * The tenant-scoped config store: it refuses a write with no tenant. Typed by the service's name so the SA-1102
   * caller census sees and classifies this writer's read and write (R-567).
   */
  svc: Pick<SystemConfigService, "get" | "set">;
  /** The audit trail (the one write) and, for the undo check and the undo read, the user. */
  db: HistoryDb;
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
  // R-2553: the undo check, the store and the audit row run as one critical section per business, so a save (or a second
  // undo) can never land between an undo's check and its write. Taken before anything is read; the shape check above
  // the lock is only the input's own (a 400 never waits). The store keeps its own transaction and an audit failure stays
  // best effort, so this is a lock, not one database transaction.
  validateNavLayoutInput(raw);
  try {
    const result = await withAdvisoryLock(
      { family: "nav-layout", key: actor.tenantId, mode: "wait", waitMs: 10_000 },
      () => writeNavLayoutLocked(deps, raw, actor),
    );
    if (!result.acquired) throw new Error("unreachable: mode wait always acquires");
    return result.value;
  } catch (e) {
    if (e instanceof LockTimeoutError) {
      throw new ConflictException({
        code: API_ERROR_CODES.CONCURRENT_UPDATE,
        message: "Another change to the menu is in progress. Please retry.",
      });
    }
    throw e;
  }
}

async function writeNavLayoutLocked(
  deps: NavLayoutWriteDeps,
  raw: unknown,
  actor: NavLayoutActor,
): Promise<NavLayout> {
  const layout = validateNavLayoutInput(raw);
  const undoOf = undoOfOf(raw);
  if (undoOf !== null) {
    // The server is the check: the client only names the row it means to undo (never trusted blindly).
    const save = await latestUndoableSave(deps, actor.tenantId);
    if (
      !save ||
      save.id !== undoOf ||
      !sameMenu(parseNavLayoutSettings(JSON.stringify(layout)), save.before)
    ) {
      throw new ConflictException({
        code: API_ERROR_CODES.NAV_LAYOUT_CHANGED,
        message: "The menu changed since you opened this page. Reload to see the latest.",
      });
    }
  }
  const before = parseNavLayoutSettings(await deps.svc.get(NAV_LAYOUT_CONFIG_KEY));
  const expected = expectedOf(raw);
  // W-1501 C6: a caller that names the menu it read gets a 409 when the stored menu moved since (checked under the lock).
  if (expected && !sameMenu(withoutClassic(expected), withoutClassic(before))) {
    throw new ConflictException({
      code: API_ERROR_CODES.NAV_LAYOUT_CHANGED,
      message: "The menu changed since you opened this page. Reload to see the latest.",
    });
  }
  const stored = JSON.stringify(layout);
  await deps.svc.set(NAV_LAYOUT_CONFIG_KEY, stored, "customer");
  const after = parseNavLayoutSettings(stored);
  const reset = after.pinned.length === 0 && after.order.length === 0 && after.hidden.length === 0;
  try {
    await deps.db.auditLog.create({
      data: {
        tenantId: actor.tenantId,
        userId: actor.userId,
        // Audit action names, not config keys (so no `const`: the settings-registry scan reads those as keys).
        action: reset ? "settings.navLayout.reset" : "settings.navLayout.update",
        entityType: "SystemConfig",
        entityId: NAV_LAYOUT_CONFIG_KEY,
        impersonatedBy: actor.impersonatedBy ?? null,
        // NavLayout is an interface (optional `preset`), which Prisma's JSON input type does not take as is; the reader
        // (shapeOf) checks every field it reads back, so the cast only names what is stored.
        meta: (undoOf !== null
          ? { before, after, undoOf }
          : { before, after }) as unknown as Prisma.InputJsonObject,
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

// ── IF-7a 7a-2: "Undo last change", one step, checked by the server ─────────────────────────────────────────

type HistoryDb = Pick<PrismaService, "auditLog" | "user">;

/** Same menu: the three lists and the preset, compared as the reader shapes them. */
const sameMenu = (a: NavLayout, b: NavLayout): boolean => JSON.stringify(a) === JSON.stringify(b);

interface UndoableSave {
  /** The audit row id: what a client sends back as `undoOf`. */
  id: string;
  before: NavLayout;
  userId: string | null;
  savedAt: Date;
}

/**
 * This tenant's newest `settings.navLayout.*` audit row, but only when it can be undone: it is not itself an undo, and
 * its `meta.after` is the menu stored now (so a save whose audit row was lost, or a newer save by someone else, offers
 * nothing). Else null. The one place that rule lives; the read and the undo write both call it.
 */
async function latestUndoableSave(
  deps: { svc: Pick<SystemConfigService, "get">; db: HistoryDb },
  tenantId: string,
): Promise<UndoableSave | null> {
  const row = await deps.db.auditLog.findFirst({
    where: {
      tenantId,
      entityType: "SystemConfig",
      entityId: NAV_LAYOUT_CONFIG_KEY,
      action: { startsWith: "settings.navLayout." },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, userId: true, createdAt: true, meta: true },
  });
  const meta = row?.meta;
  if (!row || !meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const m = meta as Record<string, unknown>;
  if ("undoOf" in m) return null; // an undo offers no undo: one step only
  const before = shapeOf(m.before);
  const after = shapeOf(m.after);
  if (!before || !after) return null;
  const current = parseNavLayoutSettings(await deps.svc.get(NAV_LAYOUT_CONFIG_KEY));
  if (!sameMenu(parseNavLayoutSettings(JSON.stringify(after)), current)) return null;
  return {
    id: row.id,
    before: parseNavLayoutSettings(JSON.stringify(before)),
    userId: row.userId,
    savedAt: row.createdAt,
  };
}

export interface PreviousNavLayout {
  previous: NavLayout | null;
  /** The audit row to send back as `undoOf`. */
  undoOf: string | null;
  /** Display name of who made the save being undone, null when unknown. */
  savedBy: string | null;
  savedAt: string | null;
}

/** What "Undo last change" can restore, and what the screen says about it. All null when there is nothing to undo. */
export async function readPreviousNavLayout(
  deps: { svc: Pick<SystemConfigService, "get">; db: HistoryDb },
  tenantId: string,
): Promise<PreviousNavLayout> {
  const save = await latestUndoableSave(deps, tenantId);
  if (!save) return { previous: null, undoOf: null, savedBy: null, savedAt: null };
  const user = save.userId
    ? await deps.db.user.findFirst({
        where: { id: save.userId, tenantId },
        select: { username: true },
      })
    : null;
  return {
    previous: save.before,
    undoOf: save.id,
    savedBy: user?.username ?? null,
    savedAt: save.savedAt.toISOString(),
  };
}
