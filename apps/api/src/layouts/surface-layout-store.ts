import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import { Prisma, SurfaceKind, SurfaceScope, UserRole } from "@prisma/client";
import type { LayoutPick, SurfaceLayoutGetResponse, SurfaceLayoutRowView } from "@routeflow/types";
import { isDeepStrictEqual } from "util";
import { writeAuditEvent } from "../audit/audit-event";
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
const DOC_MAX_BYTES = 32_768;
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

/** G4: the generic compare-and-set write, keyed by owner (surface + scope + scopeId). Red stub: the build replaces the body. */
export interface LayoutWrite {
  tenantId: string;
  surface: SurfaceKind;
  scope: SurfaceScope;
  scopeId: string;
  doc?: unknown;
  expectedVersion: number;
  actor: { userId: string | null; impersonatedBy?: string | null };
  audit: { update: "layout.dashboard.update"; reset: "layout.dashboard.reset" };
}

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

/** A8: the seam. USER beats ROLE beats TENANT; PR-A passes no tenant row (NAV will). */
export function pickLayoutRow<T>(user: T | null, role: T | null, tenant: T | null): LayoutPick<T> {
  if (user) return { source: "USER", row: user };
  if (role) return { source: "ROLE", row: role };
  if (tenant) return { source: "TENANT", row: tenant };
  return { source: "BUILT_IN", row: null };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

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
    throw new BadRequestException("doc is too large");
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
    reset: isObject(doc) && doc.reset === true,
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

  write(_w: LayoutWrite): Promise<SurfaceLayoutRowView> {
    return Promise.reject(new Error("W-1497 PR-A fix round: write() not built yet"));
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

  /**
   * Save (or, with `doc: null`, reset) the caller's own USER row. A1-A3: a create is version 1; a save must name the
   * version it read; a miss is a 409 unless the stored doc is exactly what was sent at expected+1 (a retry after a lost
   * response: 200, nothing more written). The change and its one audit row commit together or not at all. Under
   * impersonation the row is still the impersonated person's, the audit row names the support actor, and the row
   * carries `changedBySupportAt` until the person's own next save.
   */
  async saveOwnDashboard(
    who: LayoutWriter,
    input: { doc?: unknown; expectedVersion: number },
  ): Promise<SurfaceLayoutRowView> {
    const tenantId = assertMayWriteOwnLayout(who.tenantId, who.role);
    const { expectedVersion } = input;
    if (input.doc === undefined) throw new BadRequestException("doc is required (null resets)");
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      throw new BadRequestException("expectedVersion must be a whole number, 0 or more");
    }
    const sent = toStoredDoc(input.doc);
    // The client's JSON, stored as it came (a request body is JSON by construction).
    const doc = (
      who.impersonatedBy ? { ...sent, [LAYOUT_SUPPORT_KEY]: new Date().toISOString() } : sent
    ) as Prisma.InputJsonObject;
    const key = {
      tenantId,
      surface: SurfaceKind.DASHBOARD,
      scope: SurfaceScope.USER,
      scopeId: who.userId,
    };
    const unique = { tenantId_surface_scope_scopeId: key };

    return this.prisma.tenantTransaction(async (tx: Prisma.TransactionClient) => {
      const before = await tx.surfaceLayout.findUnique({ where: unique });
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
        action: input.doc === null ? "layout.dashboard.reset" : "layout.dashboard.update",
        entity: { type: "SystemConfig", id: `layout:DASHBOARD:USER:${who.userId}` },
        actor: { userId: who.userId, impersonatedBy: who.impersonatedBy ?? null, via: "STAFF" },
        before: snapshot(before),
        after: snapshot(row),
        refs: [],
      });
      return view(row);
    });
  }
}
