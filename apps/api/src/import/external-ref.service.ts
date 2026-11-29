import { BadRequestException, ConflictException, Injectable } from "@nestjs/common";
import { ImportEntityType } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { PrismaService } from "../prisma/prisma.service";

/**
 * Idempotency by external source id (spec §2). Records the mapping from a
 * source's id (e.g. Zoho `inv_884412`) to the local row it created, in a side
 * table — so re-running a migration/import UPSERTS by external id and never
 * duplicates, WITHOUT adding columns to off-limits finance models. Consumed by
 * the migration (Phase 4) and batch (Phase 5) flows.
 */
@Injectable()
export class ExternalRefService {
  constructor(private readonly prisma: PrismaService) {}

  /** Parse a combined external ref "zoho:inv_884412" → { source, externalId }. */
  parse(ref: string): { source: string; externalId: string } | null {
    const raw = (ref ?? "").trim();
    const i = raw.indexOf(":");
    if (i <= 0 || i >= raw.length - 1) return null;
    return { source: raw.slice(0, i), externalId: raw.slice(i + 1) };
  }

  /** Record/refresh the mapping (source, externalId) → local entityId. Idempotent. */
  async record(
    entityType: ImportEntityType,
    entityId: string,
    externalSource: string,
    externalId: string,
  ): Promise<void> {
    const tenantId = this.requireTenant();
    // T45 (SA-1295) + SA-1343 (e): a CONFIRMED binding is never moved to another record by a later import, and the
    // refusal is part of the WRITE (a confirm can land between a read and a write), so nothing is read here.
    //  1. update the row only if it is unconfirmed or already on this entity (idempotent);
    //  2. no such row: create it;
    //  3. the create hit the unique key: the row exists and step 1 did not match it, so it is either confirmed elsewhere
    //     (refuse) or a parallel first write that just landed (one retry of step 1 picks it up).
    const db = this.prisma.forTenant();
    const key = { tenantId, externalSource, externalId, entityType };
    const rebindUnlessConfirmed = async (): Promise<boolean> =>
      (
        await db.importExternalRef.updateMany({
          where: { ...key, OR: [{ confirmedAt: null }, { entityId }] },
          data: { entityId },
        })
      ).count > 0;
    if (await rebindUnlessConfirmed()) return;
    try {
      await db.importExternalRef.create({ data: { ...key, entityId } });
      return;
    } catch (err) {
      if ((err as { code?: string })?.code !== "P2002") throw err;
    }
    if (await rebindUnlessConfirmed()) return;
    throw new ConflictException({
      code: API_ERROR_CODES.LEGACY_IMPORT_COMMITTED_REF,
      message: "This source record is already confirmed onto another record, so it was not moved.",
    });
  }

  /** The local id previously mapped to (source, externalId), or null. */
  async findLocalId(
    entityType: ImportEntityType,
    externalSource: string,
    externalId: string,
  ): Promise<string | null> {
    const tenantId = this.requireTenant();
    const row = await this.prisma.forTenant().importExternalRef.findUnique({
      where: {
        tenantId_externalSource_externalId_entityType: {
          tenantId,
          externalSource,
          externalId,
          entityType,
        },
      },
      select: { entityId: true },
    });
    return row?.entityId ?? null;
  }

  private requireTenant(): string {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("A tenant context is required.");
    return tenantId;
  }
}
