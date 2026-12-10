/**
 * Row 562 S2b (decision 2026-12-10; specs/inventory-reset/PLAN.md §1, §3; SA-794): the APPLY of a stock reset. A reset is a
 * pre-filled count session, so this file does not write stock: it resolves the same eligible set the preview showed,
 * checks the preview's token, creates the marked session (`createResetSession`, one transaction), seeds one REPLACE line
 * per product with the target (`seedStockCountLines`, 200 per transaction) and hands the session to the engine's own
 * commit (`commitResetSession`: 50 lines per transaction, product locks, the one stock writer `applyStockMovements`).
 * A sale that lands between the seed and the commit survives, because the commit applies `counted - expected`.
 *
 * Every read goes through `forTenant()`; every relation it follows is pinned to the same tenant (B1211).
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { unitNameKey } from "@routeflow/pricing";
import type {
  StockResetApplyOutcome,
  StockResetOpenCount,
  StockResetScope,
  StockResetStaleOutcome,
  StockResetTarget,
} from "@routeflow/types";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { PrismaService } from "../prisma/prisma.service";
import type { StockResetApplyDto } from "./dto/stock-reset.dto";
import type { StartStockCountDto } from "./dto/stock-count-session.dto";
import { InventoryService } from "./inventory.service";
import { discardUnfinishedSeed } from "./stock-count-seed";
import {
  STOCK_RESET_STARTED_ACTION,
  readResetMarker,
  resetRequestIdTaken,
} from "./stock-reset-marker";
import { resetScopeWhere } from "./stock-reset-resolver";
import {
  STOCK_RESET_LIMITS,
  assertMayResetScope,
  canonicalResetScope,
  resetEligibility,
  resetPreviewToken,
  resetTargetPieces,
} from "./stock-reset-scope";
import { StockResetService } from "./stock-reset.service";

/** sha256 of the canonical request body: what a retry of the same request id must repeat exactly (R4). */
export function resetBodyHash(input: {
  scope: StockResetScope;
  target: StockResetTarget;
  includeInactive: boolean;
  reason: string;
  previewToken: string;
}): string {
  const target =
    input.target.qty === 0
      ? { qty: 0, unitLabel: null }
      : { qty: input.target.qty, unitLabel: unitNameKey(input.target.unitLabel ?? "") || null };
  return createHash("sha256")
    .update(
      JSON.stringify({
        scope: canonicalResetScope(input.scope),
        target,
        includeInactive: input.includeInactive,
        reason: input.reason.trim(),
        previewToken: input.previewToken,
      }),
    )
    .digest("hex");
}

@Injectable()
export class StockResetApplyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
  ) {}

  async apply(user: JwtPayload, dto: StockResetApplyDto): Promise<StockResetApplyOutcome> {
    const { scope, target, includeInactive } = StockResetService.fromDto(dto);
    const tenantId = this.prisma.getTenantId();
    assertMayResetScope(user, tenantId, scope);
    if (!tenantId) throw new BadRequestException("A tenant context is required.");

    const sessionId = dto.requestId;
    const bodyHash = resetBodyHash({
      scope,
      target,
      includeInactive,
      reason: dto.reason,
      previewToken: dto.previewToken,
    });
    // R4: the request id is the session id, so a retry is answered from what that id already did.
    const prior = await this.answerFromPriorSession(user, tenantId, sessionId, bodyHash);
    if (prior) return prior;
    const staleResets = await this.settleStaleOrphans(user, tenantId, sessionId);

    const { eligible, openCounts } = await this.resolve(tenantId, scope, target, includeInactive);
    const token = resetPreviewToken({
      scope,
      target,
      includeInactive,
      eligibleIds: eligible.map((e) => e.id),
    });
    if (token !== dto.previewToken) {
      throw new ConflictException({
        code: API_ERROR_CODES.RESET_SCOPE_CHANGED,
        message:
          "The products this reset would change are not the ones you previewed. Preview again.",
      });
    }
    if (eligible.length === 0) {
      throw new BadRequestException({
        code: API_ERROR_CODES.RESET_NOTHING_TO_CHANGE,
        message: "There is no product to reset in this selection.",
      });
    }

    // One engine call: the marked session, its marker row, the seed (200 lines per transaction) and, on a seed failure,
    // the discard of the half-seeded session, all in the count engine's own start.
    await this.inventory.startStockCountSession(
      { name: `Stock reset ${new Date().toISOString().slice(0, 10)}` } as StartStockCountDto,
      user,
      {
        reset: {
          sessionId,
          tenantId,
          user,
          scope,
          target,
          includeInactive,
          reason: dto.reason.trim(),
          bodyHash,
          lines: eligible.map((e) => ({
            productId: e.id,
            mode: "REPLACE" as const,
            countedQty: new Prisma.Decimal(e.target),
            boxes: null,
            pieces: null,
          })),
        },
      },
    );
    return this.finishSession(user, sessionId, eligible.length, openCounts, staleResets);
  }

  /**
   * Finishes a reset whose commit stopped part-way (a 503 with `committedLines`, a closed tab). The caller is judged by
   * the STORED scope, not by anything in the request, so an operator can't finish an admin's All reset. A line whose
   * movement exists is skipped, so no product moves twice.
   */
  async finish(user: JwtPayload, sessionId: string): Promise<StockResetApplyOutcome> {
    const tenantId = this.prisma.getTenantId();
    const db = this.prisma.forTenant();
    const marker = await readResetMarker(db, tenantId, sessionId);
    if (!marker) throw new NotFoundException("Stock reset not found");
    assertMayResetScope(user, tenantId, marker.scope ?? { kind: "all" });
    const lineCount = await db.stockCountLine.count({ where: { sessionId } });
    return this.finishSession(user, sessionId, lineCount, [], []);
  }

  private staleCutoff(): Date {
    return new Date(Date.now() - STOCK_RESET_LIMITS.staleMinutes * 60_000);
  }

  private async movementCount(sessionId: string): Promise<number> {
    return this.prisma.forTenant().stockMovement.count({
      where: { reference: `STOCK_COUNT-${sessionId}` },
    });
  }

  /** True when the session has had no progress (a seeded line, a stock movement) for the stale limit. */
  private async isStale(sessionId: string, startedAt: Date): Promise<boolean> {
    const db = this.prisma.forTenant();
    const [lines, moves] = await Promise.all([
      db.stockCountLine.aggregate({ where: { sessionId }, _max: { createdAt: true } }),
      db.stockMovement.aggregate({
        where: { reference: `STOCK_COUNT-${sessionId}` },
        _max: { createdAt: true },
      }),
    ]);
    const last = Math.max(
      startedAt.getTime(),
      lines._max.createdAt?.getTime() ?? 0,
      moves._max.createdAt?.getTime() ?? 0,
    );
    return last < this.staleCutoff().getTime();
  }

  /**
   * R4: what a request id that is already a session answers. The same exact request after success is 200
   * `alreadyCommitted`; a running one is 409 RESET_IN_PROGRESS (a stale one of the same body is finished); anything else
   * (another body, an ordinary count, a discarded session) is 409 TAKEN. A session of another business is invisible here
   * and meets the primary key at create (also TAKEN). Null: the id is free.
   */
  private async answerFromPriorSession(
    user: JwtPayload,
    tenantId: string,
    sessionId: string,
    bodyHash: string,
  ): Promise<StockResetApplyOutcome | null> {
    const db = this.prisma.forTenant();
    const session = await db.stockCountSession.findUnique({
      where: { id: sessionId },
      select: { id: true, status: true, startedAt: true, _count: { select: { lines: true } } },
    });
    if (!session) return null;
    const marker = await readResetMarker(db, tenantId, sessionId);
    const taken = async () => resetRequestIdTaken((await this.movementCount(sessionId)) === 0);
    if (!marker || marker.bodyHash !== bodyHash || session.status === "DISCARDED") {
      throw await taken();
    }
    if (session.status === "COMMITTED") {
      return this.finishSession(user, sessionId, session._count.lines, [], []);
    }
    if (!(await this.isStale(sessionId, session.startedAt))) {
      throw new ConflictException({
        code: API_ERROR_CODES.RESET_IN_PROGRESS,
        message: "This reset is still running. Wait a moment and check the result.",
        sessionId,
      });
    }
    return this.finishSession(user, sessionId, session._count.lines, [], []);
  }

  /**
   * R4: a reset that stopped part-way (a crash, a closed tab) holds its products until someone settles it. Ten minutes
   * without progress, the next reset finishes it when it has stock movements and discards it when it has none, but only
   * where the caller may reset the stored scope; otherwise it is left and listed.
   */
  private async settleStaleOrphans(
    user: JwtPayload,
    tenantId: string,
    currentId: string,
  ): Promise<StockResetStaleOutcome[]> {
    const db = this.prisma.forTenant();
    const open = await db.stockCountSession.findMany({
      where: { status: "OPEN", id: { not: currentId } },
      select: { id: true, startedAt: true },
    });
    if (open.length === 0) return [];
    const marked = await db.auditLog.findMany({
      where: {
        tenantId,
        entityType: "stock-count",
        action: STOCK_RESET_STARTED_ACTION,
        entityId: { in: open.map((o) => o.id) },
      },
      select: { entityId: true },
    });
    const markedIds = new Set(marked.map((m) => m.entityId));
    const out: StockResetStaleOutcome[] = [];
    for (const o of open) {
      if (!markedIds.has(o.id) || !(await this.isStale(o.id, o.startedAt))) continue;
      out.push({ sessionId: o.id, result: await this.settleOne(user, tenantId, o.id) });
    }
    return out;
  }

  private async settleOne(
    user: JwtPayload,
    tenantId: string,
    sessionId: string,
  ): Promise<StockResetStaleOutcome["result"]> {
    const marker = await readResetMarker(this.prisma.forTenant(), tenantId, sessionId);
    if (!marker?.scope) return "LEFT";
    try {
      assertMayResetScope(user, tenantId, marker.scope);
    } catch (e) {
      if (e instanceof ForbiddenException) return "LEFT";
      throw e;
    }
    if ((await this.movementCount(sessionId)) === 0) {
      await discardUnfinishedSeed(this.prisma, sessionId);
      return "DISCARDED";
    }
    try {
      await this.inventory.commitResetSession(sessionId, {}, user);
      return "FINISHED";
    } catch {
      return "LEFT";
    }
  }

  /** Commits the seeded session through the engine and shapes the answer. */
  private async finishSession(
    user: JwtPayload,
    sessionId: string,
    previewedCount: number,
    openCounts: StockResetOpenCount[],
    staleResets: StockResetStaleOutcome[],
  ): Promise<StockResetApplyOutcome> {
    const r = await this.inventory.commitResetSession(sessionId, {}, user);
    return {
      sessionId,
      applied: r.applied,
      previewedCount,
      skippedProducts: r.skippedProducts ?? [],
      openCounts,
      ...(r.alreadyCommitted ? { alreadyCommitted: true } : {}),
      ...(staleResets.length ? { staleResets } : {}),
    };
  }

  /**
   * The products the reset would change, judged by the same rules as the preview (`resetEligibility`), and the other open
   * counts that hold some of them. Mirrors the preview's reads so both compute the same token.
   */
  private async resolve(
    tenantId: string,
    scope: StockResetScope,
    target: StockResetTarget,
    includeInactive: boolean,
  ) {
    const db = this.prisma.forTenant();
    const where = await resetScopeWhere(db, scope, tenantId);
    const inScope = await db.product.count({ where });
    if (inScope > STOCK_RESET_LIMITS.maxProducts) {
      throw new BadRequestException({
        code: API_ERROR_CODES.RESET_TOO_MANY_PRODUCTS,
        message: `This reset covers ${inScope} products. Reset up to ${STOCK_RESET_LIMITS.maxProducts} at a time, by category.`,
      });
    }
    const products = await db.product.findMany({
      where,
      orderBy: { id: "asc" },
      select: {
        id: true,
        kind: true,
        isActive: true,
        unitsPerBox: true,
        unit: true,
        packLabel: true,
        baseUnitLabel: true,
        units: { where: { tenantId }, select: { label: true, factorToBase: true } },
        variants: { where: { tenantId, isActive: true }, select: { id: true }, take: 1 },
      },
    });
    const openLines = products.length
      ? await db.stockCountLine.findMany({
          where: {
            productId: { in: products.map((p) => p.id) },
            session: { tenantId, status: { in: ["OPEN", "REVIEW"] } },
          },
          select: { productId: true, sessionId: true, session: { select: { name: true } } },
        })
      : [];
    const held = new Set(openLines.map((l) => l.productId));
    const bySession = new Map<string, StockResetOpenCount>();
    for (const l of openLines) {
      const row = bySession.get(l.sessionId) ?? {
        sessionId: l.sessionId,
        sessionName: l.session.name,
        productCount: 0,
      };
      row.productCount++;
      bySession.set(l.sessionId, row);
    }
    const eligible: Array<{ id: string; target: number }> = [];
    for (const p of products) {
      const candidate = {
        ...p,
        kind: String(p.kind),
        hasVariants: p.variants.length > 0,
        inOpenCount: held.has(p.id),
      };
      if (resetEligibility(candidate, target, includeInactive)) continue;
      eligible.push({ id: p.id, target: resetTargetPieces(candidate, target) });
    }
    return { eligible, openCounts: [...bySession.values()] };
  }
}
