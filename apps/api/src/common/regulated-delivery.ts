import { BadRequestException } from "@nestjs/common";
import { API_ERROR_CODES } from "./api-error-codes";

/**
 * Phase 4 (W7b): regulated-delivery POD enforcement.
 *
 * A delivery stop is "regulated" when it carries a product in a TrackedCategory
 * that demands an age check and/or an identity check. The rules (spec §8):
 *   - signature POD is mandatory (no safe-drop / leave-at-door);
 *   - the demanded age / identity checks must be affirmatively captured;
 *   - an identity check must record which kind of ID was inspected.
 *
 * Pure functions so the enforcement is unit-testable in isolation and can be
 * shared by the live stop-completion paths — `routes.service.completeStop`
 * (`POST /route-runs/:id/stops/:stopId/complete`) and
 * `routes.service.completeWithPayment` (`.../complete-with-payment`). The DB
 * derivation helpers take a tenant-scoped Prisma
 * client (`prisma.forTenant()` or a transaction client) so the same code works
 * inside and outside a transaction.
 */

/** Allowed values for RouteRunStop.identityType (stored as free text). */
export const IDENTITY_TYPES = [
  "DRIVERS_LICENSE",
  "PASSPORT",
  "STATE_ID",
  "MILITARY_ID",
  "OTHER",
] as const;
export type IdentityType = (typeof IDENTITY_TYPES)[number];

export interface StopRegulatedRequirements {
  requiresAge: boolean;
  requiresId: boolean;
}

export interface AgeIdCategorySets {
  ageCats: Set<string>;
  idCats: Set<string>;
  /** True when the tenant runs at least one age/ID-gated category. */
  any: boolean;
}

/** What the driver submitted on the stop-completion request. */
export interface PodCaptureInput {
  signatureUrl?: string | null;
  safeDropEnabled?: boolean;
  ageVerified?: boolean;
  identityVerified?: boolean;
  identityType?: string | null;
}

/** The RouteRunStop columns written after a (regulated or plain) completion. */
export interface StopRegulatedPatch {
  ageCheckRequired: boolean;
  identityCheckRequired: boolean;
  ageVerified: boolean;
  identityVerified: boolean;
  identityType: string | null;
  identityVerifiedAt: Date | null;
}

/** Minimal Prisma surface these helpers need (forTenant proxy or tx client). */
export interface RegulatedDeliveryDb {
  trackedCategory: {
    findMany(
      args: unknown,
    ): Promise<Array<{ id: string; requiresAgeCheck: boolean; requiresIdCheck: boolean }>>;
  };
  orderItem: {
    findMany(args: unknown): Promise<
      Array<{
        id?: string;
        trackedCategoryId: string | null;
        product: { trackedCategoryId: string | null } | null;
        order?: { routeRunStopId: string | null } | null;
      }>
    >;
  };
}

/** The tenant's age/ID-demanding categories (ONE query; empty means the whole gate is dormant). */
async function loadAgeIdCategorySets(db: RegulatedDeliveryDb): Promise<AgeIdCategorySets> {
  const cats = await db.trackedCategory.findMany({
    where: { OR: [{ requiresAgeCheck: true }, { requiresIdCheck: true }] },
    select: { id: true, requiresAgeCheck: true, requiresIdCheck: true },
  });
  const ageCats = new Set<string>();
  const idCats = new Set<string>();
  for (const c of cats) {
    if (c.requiresAgeCheck) ageCats.add(c.id);
    if (c.requiresIdCheck) idCats.add(c.id);
  }
  return { ageCats, idCats, any: ageCats.size > 0 || idCats.size > 0 };
}

const NO_REQUIREMENT: StopRegulatedRequirements = { requiresAge: false, requiresId: false };

/**
 * B149 / B186 (SA-1418): THE ONE answer to "does this stop demand an age and/or ID check right now?".
 * The completion gate (completeStop, completeWithPayment) and every read of an OPEN stop (the driver
 * run and stop payloads, the office run page, the POD view) go through this function, so what the
 * driver is shown can never differ from what the server will enforce. The persisted
 * RouteRunStop.ageCheckRequired / identityCheckRequired pair is NOT an input: it is written at
 * completion as the record of what was enforced. A flag switched on or off mid-run, or an order linked
 * to the stop after dispatch, is picked up by the very next read.
 *
 * The requirement is the UNION of:
 *   (a) orders currently linked to each stop (`order.routeRunStopId`), and
 *   (b) with `orderItemIds` (completion only, exactly one stop): the order-items actually being handed
 *       over in this request. (b) closes a bypass: the payload can record a delivery for an item whose
 *       order is not linked to this stop, which (a) alone would miss.
 * A line's category is the order-item snapshot, else the product's current category.
 *
 * Cost: ONE query when the tenant runs no gated category (the common case), otherwise two for any
 * number of stops (the category lookup plus one order-item read across all of them).
 */
export async function stopRegulatedRequirements(
  db: RegulatedDeliveryDb,
  args: { stopIds: string[]; orderItemIds?: string[] },
): Promise<Map<string, StopRegulatedRequirements>> {
  const { stopIds, orderItemIds } = args;
  const out = new Map<string, StopRegulatedRequirements>(stopIds.map((id) => [id, NO_REQUIREMENT]));
  if (stopIds.length === 0) return out;
  const hasItems = !!orderItemIds && orderItemIds.length > 0;
  if (hasItems && stopIds.length !== 1) {
    throw new Error("stopRegulatedRequirements: orderItemIds belong to exactly one stop");
  }
  const sets = await loadAgeIdCategorySets(db);
  if (!sets.any) return out;
  const or: unknown[] = [{ order: { routeRunStopId: { in: stopIds } } }];
  if (hasItems) or.push({ id: { in: orderItemIds } });
  const items = await db.orderItem.findMany({
    where: { OR: or },
    select: {
      id: true,
      trackedCategoryId: true,
      product: { select: { trackedCategoryId: true } },
      order: { select: { routeRunStopId: true } },
    },
  });
  const acc = new Map<string, StopRegulatedRequirements>();
  const add = (stopId: string, catId: string) => {
    const cur = acc.get(stopId) ?? NO_REQUIREMENT;
    acc.set(stopId, {
      requiresAge: cur.requiresAge || sets.ageCats.has(catId),
      requiresId: cur.requiresId || sets.idCats.has(catId),
    });
  };
  for (const it of items) {
    const catId = it.trackedCategoryId ?? it.product?.trackedCategoryId ?? null;
    if (!catId) continue;
    const linked = it.order?.routeRunStopId ?? null;
    if (linked && out.has(linked)) add(linked, catId);
    if (hasItems && it.id && orderItemIds!.includes(it.id)) add(stopIds[0], catId);
  }
  for (const [stopId, req] of acc) out.set(stopId, req);
  return out;
}

/** Single-stop form of {@link stopRegulatedRequirements} (the completion gate). */
export async function stopRegulatedRequirementsOne(
  db: RegulatedDeliveryDb,
  args: { stopId: string; orderItemIds?: string[] },
): Promise<StopRegulatedRequirements> {
  const m = await stopRegulatedRequirements(db, {
    stopIds: [args.stopId],
    orderItemIds: args.orderItemIds,
  });
  return m.get(args.stopId) ?? NO_REQUIREMENT;
}

/**
 * Enforce the regulated-delivery POD rules and return the RouteRunStop patch to
 * persist. Throws BadRequestException (structured `code: REGULATED_POD_REQUIRED`
 * + `reason`) when a regulated stop is missing a required check, a signature, or
 * is being safe-dropped. For non-regulated stops it never throws — it just
 * normalises whatever the driver captured.
 */
export function assertRegulatedDeliverySatisfied(args: {
  requirements: StopRegulatedRequirements;
  capture: PodCaptureInput;
  existingSignatureUrl?: string | null;
  now?: Date;
}): StopRegulatedPatch {
  const { requirements, capture } = args;
  const now = args.now ?? new Date();
  const { requiresAge, requiresId } = requirements;

  const ageVerified = capture.ageVerified === true;
  const identityVerified = capture.identityVerified === true;
  const identityType = capture.identityType?.trim() || null;

  if (requiresAge || requiresId) {
    if (capture.safeDropEnabled === true) {
      throw new BadRequestException({
        code: API_ERROR_CODES.REGULATED_POD_REQUIRED,
        reason: "SAFE_DROP_FORBIDDEN",
        message:
          "This is a regulated delivery — it must be handed to a verified recipient (no safe-drop).",
      });
    }
    const signature = (capture.signatureUrl ?? args.existingSignatureUrl ?? "").trim();
    if (!signature) {
      throw new BadRequestException({
        code: API_ERROR_CODES.REGULATED_POD_REQUIRED,
        reason: "SIGNATURE_REQUIRED",
        message: "A signature is required to complete a regulated delivery.",
      });
    }
    if (requiresAge && !ageVerified) {
      throw new BadRequestException({
        code: API_ERROR_CODES.REGULATED_POD_REQUIRED,
        reason: "AGE_CHECK_REQUIRED",
        message: "Confirm the recipient meets the minimum age before completing this delivery.",
      });
    }
    if (requiresId && !identityVerified) {
      throw new BadRequestException({
        code: API_ERROR_CODES.REGULATED_POD_REQUIRED,
        reason: "ID_CHECK_REQUIRED",
        message: "Verify the recipient's ID before completing this delivery.",
      });
    }
    if (requiresId && !identityType) {
      throw new BadRequestException({
        code: API_ERROR_CODES.REGULATED_POD_REQUIRED,
        reason: "ID_TYPE_REQUIRED",
        message: "Record which type of ID was checked.",
      });
    }
  }

  return {
    ageCheckRequired: requiresAge,
    identityCheckRequired: requiresId,
    ageVerified,
    identityVerified,
    identityType: identityVerified ? identityType : null,
    identityVerifiedAt: identityVerified ? now : null,
  };
}
