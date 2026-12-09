import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, SurfaceKind, SurfaceScope, UserRole, UserStatus } from "@prisma/client";
import type {
  LayoutPick,
  SurfaceLayoutGetResponse,
  SurfaceLayoutRoleResponse,
  SurfaceLayoutRowView,
} from "@routeflow/types";
import { isDeepStrictEqual } from "util";
import { writeAuditEvent } from "../audit/audit-event";
import type { AuditEventId } from "../audit/audit-event-registry";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { PrismaService } from "../prisma/prisma.service";

/**
 * W-1497 PR-A: the ONE writer of `SurfaceLayout` (surface-layout-writers.spec.ts pins it). Compare-and-set on the row's
 * `version`: a create writes 1, a save names the version it read (`expectedVersion`), a reset keeps the row and stores a
 * tombstone, so versions only ever climb and a stale client can never match again. The API never value-imports
 * `@routeflow/types` (L-261), so the tombstone and the pick chain are literals here (the shapes are in packages/types).
 */
export const LAYOUT_RESET_DOC = { reset: true } as const;
/** Where a support save is remembered: inside `doc`, stripped on every read and every compare, never client-settable. */
export const LAYOUT_SUPPORT_KEY = "changedBySupportAt";
/** G6: a saved doc is small by rule: at most this many serialized bytes, widget ids across its lists, characters an id. */
const DOC_MAX_BYTES = 4096;
const DOC_MAX_IDS = 32;
const ID_MAX_CHARS = 64;
/** The doc's id lists (packages/types dashboard-layout.ts `LayoutDoc`). */
const ID_LISTS = ["widgets", "hidden"] as const;
const WRITABLE: readonly UserRole[] = [UserRole.OPERATOR, UserRole.TENANT_ADMIN];

export interface LayoutReader {
  tenantId: string;
  userId: string;
  role: UserRole;
}
export interface LayoutWriter extends LayoutReader {
  /** The platform admin who really acted, under impersonation. */
  impersonatedBy?: string | null;
}

/**
 * G4: one compare-and-set write for ANY owner key (surface + scope + scopeId), so the dashboard's own save, PR-D role
 * defaults and W-1499's NAV rows all call it unchanged. `doc: null` resets; `actor.impersonatedBy` sets the support
 * marker. The caller has already decided who may write this key; `audit` names the registry rows it writes.
 */
export interface LayoutWrite {
  tenantId: string;
  surface: SurfaceKind;
  scope: SurfaceScope;
  scopeId: string;
  doc?: unknown;
  expectedVersion: number;
  actor: { userId: string | null; impersonatedBy?: string | null };
  audit: { update: AuditEventId; reset: AuditEventId };
}

const DASHBOARD_AUDIT = {
  update: "layout.dashboard.update",
  reset: "layout.dashboard.reset",
} as const;

type Row = {
  scopeId: string;
  doc: Prisma.JsonValue;
  version: number;
  updatedAt: Date;
};

const coded = (code: string, message: string) => ({ statusCode: 403, code, message });
export const layoutNoTenant = (): ForbiddenException =>
  new ForbiddenException(
    coded(
      API_ERROR_CODES.LAYOUT_NO_TENANT,
      "Layouts are saved per business; no business is selected",
    ),
  );
export const layoutRoleNotAllowed = (): ForbiddenException =>
  new ForbiddenException(
    coded(API_ERROR_CODES.LAYOUT_ROLE_NOT_ALLOWED, "Your account cannot save its own layout"),
  );
/** One answer for "no such row" and "not yours", so an id from another business never confirms it exists. */
const layoutNotFound = (): NotFoundException => new NotFoundException("Role not found");
const layoutConflict = (currentVersion: number): ConflictException =>
  new ConflictException({
    statusCode: 409,
    code: API_ERROR_CODES.LAYOUT_VERSION_CONFLICT,
    message: "Your layout changed since you opened this page. Reload to see the latest.",
    currentVersion,
  });

/** A5, A6: no business, then a role that may not keep its own layout, refused before anything is read or written. */
export function assertMayWriteOwnLayout(tenantId: string | null, role: UserRole): string {
  if (!tenantId) throw layoutNoTenant();
  if (!WRITABLE.includes(role)) throw layoutRoleNotAllowed();
  return tenantId;
}

/**
 * A8: the seam. USER beats ROLE beats TENANT, and a reset (tombstone) row never wins: it only keeps the version, so the
 * next source speaks. PR-A passes no tenant row (NAV will).
 */
export function pickLayoutRow<T extends { doc: unknown }>(
  user: T | null,
  role: T | null,
  tenant: T | null,
): LayoutPick<T> {
  if (user && !isTombstone(user.doc)) return { source: "USER", row: user };
  if (role && !isTombstone(role.doc)) return { source: "ROLE", row: role };
  if (tenant && !isTombstone(tenant.doc)) return { source: "TENANT", row: tenant };
  return { source: "BUILT_IN", row: null };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** A reset's stored doc: `{ reset: true }` and nothing else (the support marker aside). */
const isTombstone = (doc: unknown): boolean =>
  isObject(doc) &&
  doc.reset === true &&
  Object.keys(doc).every((k) => k === "reset" || k === LAYOUT_SUPPORT_KEY);

/** The stored doc without the support marker, and the marker. */
function splitDoc(stored: unknown): { doc: unknown; changedBySupportAt: string | null } {
  if (!isObject(stored) || !(LAYOUT_SUPPORT_KEY in stored)) {
    return { doc: stored, changedBySupportAt: null };
  }
  const { [LAYOUT_SUPPORT_KEY]: mark, ...doc } = stored;
  return { doc, changedBySupportAt: typeof mark === "string" ? mark : null };
}

const view = (r: Row): SurfaceLayoutRowView => ({
  scopeId: r.scopeId,
  version: r.version,
  updatedAt: r.updatedAt.toISOString(),
  ...splitDoc(r.doc),
});

/** What the client sent, as stored: null resets, an object is kept as is (unknown ids too), the marker is never theirs. */
function toStoredDoc(doc: unknown): Record<string, unknown> {
  if (doc === null) return { ...LAYOUT_RESET_DOC };
  if (!isObject(doc)) throw new BadRequestException("doc must be an object, or null to reset");
  if (Buffer.byteLength(JSON.stringify(doc)) > DOC_MAX_BYTES) {
    throw new BadRequestException(`The layout is too large: at most ${DOC_MAX_BYTES} bytes`);
  }
  const ids = ID_LISTS.flatMap((k) => (Array.isArray(doc[k]) ? (doc[k] as unknown[]) : []));
  if (ids.length > DOC_MAX_IDS) {
    throw new BadRequestException(`A layout lists at most ${DOC_MAX_IDS} widgets in all`);
  }
  if (ids.some((id) => typeof id === "string" && id.length > ID_MAX_CHARS)) {
    throw new BadRequestException(`A widget id is at most ${ID_MAX_CHARS} characters`);
  }
  const { [LAYOUT_SUPPORT_KEY]: _forged, ...rest } = doc;
  return rest;
}

/** Audit snapshot: ids and counts only (a client-chosen key name must never reach the audit scan). */
function snapshot(r: Row | null): Record<string, unknown> | null {
  if (!r) return null;
  const { doc } = splitDoc(r.doc);
  const ids = (k: string): string[] => {
    const v = isObject(doc) ? doc[k] : null;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 50) : [];
  };
  return {
    version: r.version,
    reset: isTombstone(doc),
    widgets: ids("widgets"),
    hidden: ids("hidden"),
  };
}

@Injectable()
export class SurfaceLayoutStore {
  constructor(private readonly prisma: PrismaService) {}

  /** A4: the person's own row and their role's row, raw, with which one wins. The web resolves them. */
  async readDashboard(who: LayoutReader): Promise<SurfaceLayoutGetResponse> {
    const db = this.prisma.forTenant();
    const roleScopeId = await this.roleScopeId(who);
    const rows = await db.surfaceLayout.findMany({
      where: {
        tenantId: who.tenantId,
        surface: SurfaceKind.DASHBOARD,
        OR: [
          { scope: SurfaceScope.USER, scopeId: who.userId },
          { scope: SurfaceScope.ROLE, scopeId: roleScopeId },
        ],
      },
    });
    const user = rows.find((r) => r.scope === SurfaceScope.USER) ?? null;
    const role = rows.find((r) => r.scope === SurfaceScope.ROLE) ?? null;
    return {
      surface: "DASHBOARD",
      source: pickLayoutRow(user, role, null).source,
      roleScopeId,
      user: user && view(user),
      role: role && view(role),
    };
  }

  /** A7: the person's StaffRole id when that role exists in this business, else `builtin:<role>`. */
  private async roleScopeId(who: LayoutReader): Promise<string> {
    const db = this.prisma.forTenant();
    const u = await db.user.findFirst({
      where: { id: who.userId, tenantId: who.tenantId },
      select: { staffRoleId: true },
    });
    if (u?.staffRoleId) {
      const r = await db.staffRole.findFirst({
        where: { id: u.staffRoleId, tenantId: who.tenantId },
        select: { id: true },
      });
      if (r) return r.id;
    }
    return `builtin:${who.role}`;
  }

  /** The caller's own dashboard row (A5, A6 checked here, then the generic write on their USER key). */
  async saveOwnDashboard(
    who: LayoutWriter,
    input: { doc?: unknown; expectedVersion: number },
  ): Promise<SurfaceLayoutRowView> {
    const tenantId = assertMayWriteOwnLayout(who.tenantId, who.role);
    return this.write({
      tenantId,
      surface: SurfaceKind.DASHBOARD,
      scope: SurfaceScope.USER,
      scopeId: who.userId,
      doc: input.doc,
      expectedVersion: input.expectedVersion,
      actor: { userId: who.userId, impersonatedBy: who.impersonatedBy },
      audit: DASHBOARD_AUDIT,
    });
  }

  /** PR-D: the slot must be a built-in role someone keeps a layout for, or a StaffRole of THIS business (else 404). */
  private async roleSlot(tenantId: string, id: string): Promise<{ builtin: UserRole | null }> {
    const m = /^builtin:([A-Z_]+)$/.exec(id);
    if (m) {
      const role = WRITABLE.find((r) => r === m[1]);
      if (!role) throw layoutNotFound();
      return { builtin: role };
    }
    const found = /^[A-Za-z0-9_-]{1,64}$/.test(id)
      ? await this.prisma
          .forTenant()
          .staffRole.findFirst({ where: { id, tenantId }, select: { id: true } })
      : null;
    if (!found) throw layoutNotFound();
    return { builtin: null };
  }

  /** PR-D: a role's saved default and how many of its people keep their own layout (a reset row is not one). */
  async readRoleDashboard(
    tenantId: string,
    roleScopeId: string,
  ): Promise<SurfaceLayoutRoleResponse> {
    const { builtin } = await this.roleSlot(tenantId, roleScopeId);
    const db = this.prisma.forTenant();
    const people = await db.user.findMany({
      where: {
        tenantId,
        status: UserStatus.ACTIVE,
        ...(builtin ? { role: builtin, staffRoleId: null } : { staffRoleId: roleScopeId }),
      },
      select: { id: true },
    });
    const [role, own] = await Promise.all([
      db.surfaceLayout.findUnique({
        where: {
          tenantId_surface_scope_scopeId: {
            tenantId,
            surface: SurfaceKind.DASHBOARD,
            scope: SurfaceScope.ROLE,
            scopeId: roleScopeId,
          },
        },
      }),
      db.surfaceLayout.findMany({
        where: {
          tenantId,
          surface: SurfaceKind.DASHBOARD,
          scope: SurfaceScope.USER,
          scopeId: { in: people.map((u) => u.id) },
        },
        select: { doc: true },
      }),
    ]);
    return {
      roleScopeId,
      role: role && role.tenantId === tenantId ? view(role) : null,
      personalCount: own.filter((r) => !isTombstone(r.doc)).length,
    };
  }

  /**
   * PR-D: a business admin (or support, owner Q2) saves or resets a role's default. Support is named in the audit row
   * whether it impersonates or acts as itself; a platform admin has no person row, so its actor userId is null.
   */
  async saveRoleDashboard(
    who: LayoutWriter,
    roleScopeId: string,
    input: { doc?: unknown; expectedVersion: number },
  ): Promise<SurfaceLayoutRowView> {
    if (who.role !== UserRole.TENANT_ADMIN && who.role !== UserRole.SUPER_ADMIN) {
      throw layoutRoleNotAllowed();
    }
    await this.roleSlot(who.tenantId, roleScopeId);
    const platform = who.role === UserRole.SUPER_ADMIN && !who.impersonatedBy;
    return this.write({
      tenantId: who.tenantId,
      surface: SurfaceKind.DASHBOARD,
      scope: SurfaceScope.ROLE,
      scopeId: roleScopeId,
      doc: input.doc,
      expectedVersion: input.expectedVersion,
      actor: {
        userId: platform ? null : who.userId,
        impersonatedBy: platform ? who.userId : who.impersonatedBy,
      },
      audit: DASHBOARD_AUDIT,
    });
  }

  /**
   * Save (or, with `doc: null`, reset) one owner's row. A1-A3: a create is version 1; a save must name the version it
   * read; a miss is a 409 unless the stored doc is exactly what was sent at expected+1 (a retry after a lost response:
   * 200, nothing more written). The change and its one audit row commit together or not at all. Under impersonation the
   * audit row names the support actor and the row carries `changedBySupportAt` until the owner's own next save.
   */
  async write(w: LayoutWrite): Promise<SurfaceLayoutRowView> {
    const { tenantId, expectedVersion } = w;
    if (tenantId !== this.prisma.getTenantId()) throw layoutNotFound();
    if (w.doc === undefined) throw new BadRequestException("doc is required (null resets)");
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      throw new BadRequestException("expectedVersion must be a whole number, 0 or more");
    }
    const sent = toStoredDoc(w.doc);
    const support = w.actor.impersonatedBy ?? null;
    // The client's JSON, stored as it came (a request body is JSON by construction).
    const doc = (
      support ? { ...sent, [LAYOUT_SUPPORT_KEY]: new Date().toISOString() } : sent
    ) as Prisma.InputJsonObject;
    const key = { tenantId, surface: w.surface, scope: w.scope, scopeId: w.scopeId };
    const unique = { tenantId_surface_scope_scopeId: key };

    return this.prisma.tenantTransaction(async (tx: Prisma.TransactionClient) => {
      const before = await tx.surfaceLayout.findUnique({ where: unique });
      // The store asserts the tenant itself: a row of another business is never written, whatever the client scoped to.
      if (before && before.tenantId !== tenantId) throw layoutNotFound();
      let wrote = false;
      if ((before?.version ?? 0) === expectedVersion) {
        // Both forms are atomic and never raise on a lost race: createMany skips a duplicate key, updateMany matches
        // only the version read (Postgres re-checks it after the other writer commits).
        const { count } =
          expectedVersion === 0
            ? await tx.surfaceLayout.createMany({
                data: [{ ...key, doc, version: 1 }],
                skipDuplicates: true,
              })
            : await tx.surfaceLayout.updateMany({
                where: { ...key, version: expectedVersion },
                data: { doc, version: expectedVersion + 1 },
              });
        wrote = count === 1;
      }
      const row = await tx.surfaceLayout.findUnique({ where: unique });
      if (!wrote) {
        if (
          row &&
          row.version === expectedVersion + 1 &&
          isDeepStrictEqual(splitDoc(row.doc).doc, sent)
        ) {
          return view(row);
        }
        throw layoutConflict(row?.version ?? 0);
      }
      if (!row) throw new Error("layout row missing after write");
      await writeAuditEvent(tx, {
        tenantId,
        action: w.doc === null ? w.audit.reset : w.audit.update,
        entity: { type: "SurfaceLayout", id: `layout:${w.surface}:${w.scope}:${w.scopeId}` },
        actor: { userId: w.actor.userId, impersonatedBy: support, via: "STAFF" },
        before: snapshot(before),
        after: snapshot(row),
        refs: [],
      });
      return view(row);
    });
  }
}
