import { assertSafeLicense } from "../common/text-cell-guards";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { NotificationsService } from "../notifications/notifications.service";
import { EmailService } from "../email/email.service";
import { emailParagraph } from "../email/email-layout";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { CreateAuthorizationDto } from "./dto/create-authorization.dto";
import { RejectAuthorizationDto } from "./dto/reject-authorization.dto";
import { RenewAuthorizationDto } from "./dto/renew-authorization.dto";
import { SubmitAuthorizationDto } from "./dto/submit-authorization.dto";
import { escapeHtml } from "../common/html-escape";
import { calendarFieldStamp } from "../common/calendar-date";
import { isLicenceExpired, licenceZone } from "./licence-validity";
import { NOT_LIMITED_STAFF } from "../auth/access/invoices-only";

/** SA-1084: this service shows a license number to staff and to the buyer who owns it, so every read and write here asks for it by name. */
const LICENSE_VISIBLE = { licenseNumber: false } as const;

export interface BuyerAuthorizationRow {
  trackedCategoryId: string;
  categoryName: string;
  status: "NONE" | "PENDING_REVIEW" | "VERIFIED" | "EXPIRED" | "REJECTED";
  source: "RETAILER_SUBMITTED" | "WHOLESALER_ADDED" | null;
  licenseNumber: string | null;
  expiresAt: Date | null;
  documentKey: string | null;
  submittedAt: Date | null;
  verifiedAt: Date | null;
}

/** A license authorization that is expiring soon (30/7/1) or already expired — W7b bell. */
export interface ExpiringAuthorization {
  id: string;
  customerId: string;
  customerName: string;
  trackedCategoryId: string;
  categoryName: string;
  status: "VERIFIED" | "EXPIRED";
  expiresAt: Date | null;
  /** 30 | 7 | 1 for an expiring-soon VERIFIED row; null once expired. */
  bucket: 30 | 7 | 1 | null;
  expired: boolean;
}

const DAY_MS = 86_400_000;

/**
 * Phase 4 (W6): the CustomerAuthorization lifecycle
 * (NONE → PENDING_REVIEW → VERIFIED → EXPIRED/REJECTED). Two paths to VERIFIED:
 * wholesaler-added (operator adds → VERIFIED immediately) and retailer-submitted
 * (buyer submits → PENDING_REVIEW → operator approves). All writes stamp the
 * immutable verifier snapshot and are tenant-scoped via prisma.forTenant().
 */
@Injectable()
export class AuthorizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly email: EmailService,
  ) {}

  async findForCustomer(customerId: string) {
    return this.prisma.forTenant().customerAuthorization.findMany({
      where: { customerId },
      omit: LICENSE_VISIBLE,
      include: { trackedCategory: { select: { id: true, name: true, requiresLicense: true } } },
      orderBy: [{ createdAt: "desc" }],
    });
  }

  /**
   * Buyer-facing list (W6b): every `requiresLicense` category for this seller,
   * left-joined with the buyer's authorization row so the buyer sees each
   * category with its current status (NONE when they've never submitted). Expiry
   * is evaluated lazily (VERIFIED past `expiresAt` reads as EXPIRED) so the list
   * agrees with the sale guard even before the W7 cron flips the persisted status.
   */
  async listForBuyer(customerId: string, now = new Date()): Promise<BuyerAuthorizationRow[]> {
    const categories = await this.prisma.forTenant().trackedCategory.findMany({
      where: { requiresLicense: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
    if (categories.length === 0) return [];
    const zone = await licenceZone(this.prisma);

    const auths = await this.prisma.forTenant().customerAuthorization.findMany({
      where: { customerId, trackedCategoryId: { in: categories.map((c) => c.id) } },
      omit: LICENSE_VISIBLE,
    });
    const byId = new Map(auths.map((a) => [a.trackedCategoryId, a]));

    return categories.map((c) => {
      const a = byId.get(c.id);
      const expired = !!(
        a?.status === "VERIFIED" &&
        a.expiresAt &&
        isLicenceExpired(a.expiresAt, now, zone)
      );
      return {
        trackedCategoryId: c.id,
        categoryName: c.name,
        status: a ? (expired ? "EXPIRED" : a.status) : "NONE",
        source: a?.source ?? null,
        licenseNumber: a?.licenseNumber ?? null,
        expiresAt: a?.expiresAt ?? null,
        documentKey: a?.documentKey ?? null,
        submittedAt: a?.createdAt ?? null,
        verifiedAt: a?.verifiedAt ?? null,
      };
    });
  }

  /**
   * W7b expiry bell (operator): every license-required authorization in the tenant
   * that is already EXPIRED or VERIFIED-and-expiring within `withinDays`. Mirrors
   * the sweep's gating (requiresLicense only — tobacco is never surfaced).
   */
  async findExpiringSoon(withinDays = 30, now = new Date()): Promise<ExpiringAuthorization[]> {
    // This is a tenant-wide list. A SUPER_ADMIN carries no tenant context, so
    // forTenant() would run UNSCOPED across all tenants — return nothing instead
    // of leaking every tenant's licenses (the bell is a per-tenant operator tool).
    if (!this.prisma.getTenantId()) return [];
    const zone = await licenceZone(this.prisma);
    return this.mapExpiring(await this.queryExpiring(withinDays, now), now, zone);
  }

  /** W7b expiry bell (buyer): the caller's own expiring/expired licenses at this seller. */
  async findExpiringForCustomer(
    customerId: string,
    withinDays = 30,
    now = new Date(),
  ): Promise<ExpiringAuthorization[]> {
    const zone = await licenceZone(this.prisma);
    return this.mapExpiring(await this.queryExpiring(withinDays, now, customerId), now, zone);
  }

  private async queryExpiring(withinDays: number, now: Date, customerId?: string) {
    const horizon = new Date(now.getTime() + withinDays * DAY_MS);
    return this.prisma.forTenant().customerAuthorization.findMany({
      where: {
        ...(customerId ? { customerId } : {}),
        trackedCategory: { requiresLicense: true },
        OR: [{ status: "EXPIRED" }, { status: "VERIFIED", expiresAt: { not: null, lte: horizon } }],
      },
      include: {
        customer: { select: { businessName: true } },
        trackedCategory: { select: { name: true } },
      },
      orderBy: [{ expiresAt: "asc" }],
    });
  }

  private mapExpiring(
    rows: Array<{
      id: string;
      customerId: string;
      trackedCategoryId: string;
      status: string;
      expiresAt: Date | null;
      customer: { businessName: string | null } | null;
      trackedCategory: { name: string } | null;
    }>,
    now: Date,
    zone: string | null,
  ): ExpiringAuthorization[] {
    return rows.map((a) => {
      let expired = a.status === "EXPIRED";
      let bucket: 30 | 7 | 1 | null = null;
      if (!expired && a.expiresAt) {
        const ms = new Date(a.expiresAt).getTime() - now.getTime();
        if (isLicenceExpired(a.expiresAt, now, zone)) expired = true;
        else if (ms <= DAY_MS) bucket = 1;
        else if (ms <= 7 * DAY_MS) bucket = 7;
        else if (ms <= 30 * DAY_MS) bucket = 30;
      }
      return {
        id: a.id,
        customerId: a.customerId,
        customerName: a.customer?.businessName ?? "Customer",
        trackedCategoryId: a.trackedCategoryId,
        categoryName: a.trackedCategory?.name ?? "",
        status: expired ? "EXPIRED" : "VERIFIED",
        expiresAt: a.expiresAt,
        bucket,
        expired,
      };
    });
  }

  /**
   * Retailer-submitted (W6b): the buyer self-serve path → PENDING_REVIEW.
   * Upserts on unique(customer, category) but NEVER stamps a verifier (a buyer is
   * not a verifier) and NEVER clobbers a live VERIFIED authorization. Notifies the
   * seller's operators so they can approve/reject. Runs inside the buyer request's
   * tenant context (BuyerTenantInterceptor), so `forTenant()`/`getTenantId()` are
   * scoped to the active seller.
   */
  async submit(customerId: string, dto: SubmitAuthorizationDto) {
    await this.assertCustomer(customerId);
    const category = await this.assertLicenseCategory(dto.trackedCategoryId);

    const now = new Date();
    const zone = await licenceZone(this.prisma);
    const existing = await this.prisma.forTenant().customerAuthorization.findUnique({
      where: {
        customerId_trackedCategoryId: { customerId, trackedCategoryId: dto.trackedCategoryId },
      },
      omit: LICENSE_VISIBLE,
    });
    // A buyer must not knock a currently-valid license back into review.
    this.assertNotLiveVerified(existing, now, zone);
    assertSafeLicense({ licenseNumber: dto.licenseNumber }, existing); // B964: buyer-typed, change-only, before any write

    const submitted = {
      status: "PENDING_REVIEW" as const,
      source: "RETAILER_SUBMITTED" as const,
      licenseNumber: dto.licenseNumber,
      expiresAt: calendarFieldStamp(dto.expiresAt, "expiresAt"),
      documentKey: dto.documentKey ?? null,
      // Clear any stale verifier snapshot from a prior (now expired/rejected) cycle —
      // a PENDING row is unverified by definition.
      verifiedById: null,
      verifiedByName: null,
      verifiedAt: null,
      // Re-arm expiry notifications: a fresh submission supersedes prior state.
      expiryNotifiedAt: null,
      expiringSoonNotifiedBucket: null,
    };

    let auth;
    try {
      auth = existing
        ? await this.prisma.forTenant().customerAuthorization.update({
            where: { id: existing.id },
            data: submitted,
            omit: LICENSE_VISIBLE,
          })
        : await (this.prisma.forTenant().customerAuthorization.create as any)({
            data: { customerId, trackedCategoryId: dto.trackedCategoryId, ...submitted },
            omit: LICENSE_VISIBLE,
          });
    } catch (err: any) {
      // Same composite-unique race guard as create().
      if (err?.code !== "P2002") throw err;
      const raced = await this.prisma.forTenant().customerAuthorization.findUnique({
        where: {
          customerId_trackedCategoryId: { customerId, trackedCategoryId: dto.trackedCategoryId },
        },
        omit: LICENSE_VISIBLE,
      });
      if (!raced) throw err;
      // The row we raced may be a VERIFIED license a concurrent operator create()
      // just wrote — re-apply the guard so we never demote it (and lose its
      // verifier snapshot) via the catch path.
      this.assertNotLiveVerified(raced, now, zone);
      auth = await this.prisma.forTenant().customerAuthorization.update({
        where: { id: raced.id },
        data: submitted,
        omit: LICENSE_VISIBLE,
      });
    }

    await this.audit.log({
      tenantId: this.prisma.getTenantId(),
      userId: null,
      action: "regulated_authorization.submitted",
      entityType: "CustomerAuthorization",
      entityId: auth.id,
      meta: {
        customerId,
        trackedCategoryId: dto.trackedCategoryId,
        source: "RETAILER_SUBMITTED",
        shareConsent: dto.shareConsent,
      },
    });

    // Best-effort — a notification failure must not fail the submission.
    await this.notifyOperatorsOfSubmission(customerId, category.name).catch(() => {});
    return auth;
  }

  /** Wholesaler-added: VERIFIED immediately. Upserts on unique(customer, category). */
  async create(customerId: string, dto: CreateAuthorizationDto, user: JwtPayload) {
    await this.assertCustomer(customerId);
    await this.assertCategory(dto.trackedCategoryId);
    const verifiedSnapshot = {
      status: "VERIFIED" as const,
      source: "WHOLESALER_ADDED" as const,
      licenseNumber: dto.licenseNumber ?? null,
      expiresAt: dto.expiresAt ? calendarFieldStamp(dto.expiresAt, "expiresAt") : null,
      documentKey: dto.documentKey ?? null,
      verifiedById: user.sub,
      verifiedByName: user.username,
      verifiedAt: new Date(),
      // W7: a fresh verification re-arms the expiry notifications.
      expiryNotifiedAt: null,
      expiringSoonNotifiedBucket: null,
    };
    // forTenant() can't inject tenantId into a composite-unique upsert — findFirst + create/update.
    const existing = await this.prisma.forTenant().customerAuthorization.findUnique({
      where: {
        customerId_trackedCategoryId: { customerId, trackedCategoryId: dto.trackedCategoryId },
      },
      omit: LICENSE_VISIBLE,
    });
    assertSafeLicense({ licenseNumber: dto.licenseNumber }, existing); // B964: staff-typed, change-only, before any write
    let auth;
    try {
      auth = existing
        ? await this.prisma.forTenant().customerAuthorization.update({
            where: { id: existing.id },
            data: verifiedSnapshot,
            omit: LICENSE_VISIBLE,
          })
        : await (this.prisma.forTenant().customerAuthorization.create as any)({
            data: { customerId, trackedCategoryId: dto.trackedCategoryId, ...verifiedSnapshot },
            omit: LICENSE_VISIBLE,
          });
    } catch (err: any) {
      // Concurrent add of the same (customer, category) races the composite unique;
      // resolve to the now-existing row instead of surfacing a raw 500.
      if (err?.code !== "P2002") throw err;
      const raced = await this.prisma.forTenant().customerAuthorization.findUnique({
        where: {
          customerId_trackedCategoryId: { customerId, trackedCategoryId: dto.trackedCategoryId },
        },
        omit: LICENSE_VISIBLE,
      });
      if (!raced) throw err;
      auth = await this.prisma.forTenant().customerAuthorization.update({
        where: { id: raced.id },
        data: verifiedSnapshot,
        omit: LICENSE_VISIBLE,
      });
    }
    await this.log(user, auth.id, "created", { customerId, source: "WHOLESALER_ADDED" });
    return auth;
  }

  async approve(customerId: string, authId: string, user: JwtPayload) {
    const auth = await this.getOwned(customerId, authId);
    if (auth.status !== "PENDING_REVIEW")
      throw new BadRequestException("Only pending authorizations can be approved");
    const updated = await this.prisma.forTenant().customerAuthorization.update({
      where: { id: authId },
      omit: LICENSE_VISIBLE,
      data: {
        status: "VERIFIED",
        verifiedById: user.sub,
        verifiedByName: user.username,
        verifiedAt: new Date(),
        expiryNotifiedAt: null,
        expiringSoonNotifiedBucket: null,
      },
    });
    await this.log(user, authId, "approved", { customerId });
    return updated;
  }

  async reject(customerId: string, authId: string, dto: RejectAuthorizationDto, user: JwtPayload) {
    const auth = await this.getOwned(customerId, authId);
    if (auth.status !== "PENDING_REVIEW")
      throw new BadRequestException("Only pending authorizations can be rejected");
    const updated = await this.prisma.forTenant().customerAuthorization.update({
      where: { id: authId },
      omit: LICENSE_VISIBLE,
      data: { status: "REJECTED" },
    });
    await this.log(user, authId, "rejected", { customerId, reason: dto.reason ?? null });
    return updated;
  }

  /** Re-verify with a fresh license/expiry (spec §8 "update one field + re-verify"). */
  async renew(customerId: string, authId: string, dto: RenewAuthorizationDto, user: JwtPayload) {
    const auth = await this.getOwned(customerId, authId);
    assertSafeLicense({ licenseNumber: dto.licenseNumber }, auth); // B964: change-only, before any write
    // Renew re-verifies — only from an already-vetted state. Blocks laundering a
    // REJECTED / PENDING_REVIEW / NONE row straight to VERIFIED (bypassing approve()).
    if (auth.status !== "VERIFIED" && auth.status !== "EXPIRED")
      throw new BadRequestException("Only verified or expired authorizations can be renewed");
    const updated = await this.prisma.forTenant().customerAuthorization.update({
      where: { id: authId },
      omit: LICENSE_VISIBLE,
      data: {
        status: "VERIFIED",
        ...(dto.licenseNumber !== undefined ? { licenseNumber: dto.licenseNumber } : {}),
        // Re-arm expiry notifications ONLY when the expiry window actually moves —
        // else a renew that only touches the license number would re-warn the same
        // 30/7/1 bucket on the next sweep.
        ...(dto.expiresAt !== undefined
          ? {
              expiresAt: calendarFieldStamp(dto.expiresAt, "expiresAt"),
              expiryNotifiedAt: null,
              expiringSoonNotifiedBucket: null,
            }
          : {}),
        ...(dto.documentKey !== undefined ? { documentKey: dto.documentKey } : {}),
        verifiedById: user.sub,
        verifiedByName: user.username,
        verifiedAt: new Date(),
      },
    });
    await this.log(user, authId, "renewed", { customerId, prevStatus: auth.status });
    return updated;
  }

  private async assertCustomer(customerId: string) {
    const customer = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { id: customerId }, select: { id: true } });
    if (!customer) throw new NotFoundException("Customer not found");
  }

  /** The category must belong to THIS tenant — forTenant() returns null for a
   *  cross-tenant id, so this blocks writing a row that FK-references another
   *  tenant's category. */
  private async assertCategory(trackedCategoryId: string) {
    const cat = await this.prisma
      .forTenant()
      .trackedCategory.findFirst({ where: { id: trackedCategoryId }, select: { id: true } });
    if (!cat) throw new NotFoundException("Tracked category not found");
  }

  /** Refuse to demote a still-valid VERIFIED license back into review. Applied both
   *  before the upsert AND in the P2002 catch (the raced row may be a VERIFIED
   *  license a concurrent operator create() just wrote). */
  private assertNotLiveVerified(
    row: { status: string; expiresAt: Date | null } | null,
    now: Date,
    zone: string | null,
  ): void {
    if (row && row.status === "VERIFIED" && !isLicenceExpired(row.expiresAt, now, zone)) {
      throw new BadRequestException(
        "This license is already verified with this seller — it doesn't need to be resubmitted.",
      );
    }
  }

  /** Buyer submissions are only meaningful for license-gated categories. Returns
   *  the category (tenant-scoped, so a cross-tenant id 404s). */
  private async assertLicenseCategory(trackedCategoryId: string) {
    const cat = await this.prisma.forTenant().trackedCategory.findFirst({
      where: { id: trackedCategoryId },
      select: { id: true, name: true, requiresLicense: true },
    });
    if (!cat) throw new NotFoundException("Tracked category not found");
    if (!cat.requiresLicense)
      throw new BadRequestException("This category does not require a license.");
    return cat;
  }

  /** Notify the seller's operators (push + email) that a buyer submitted a license
   *  for review. Mirrors AuthorizationExpiryService.notify; best-effort per recipient. */
  private async notifyOperatorsOfSubmission(
    customerId: string,
    categoryName: string,
  ): Promise<void> {
    const tenantId = this.prisma.getTenantId();
    const customer = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { id: customerId }, select: { businessName: true } });
    const who = customer?.businessName ?? "A customer";
    const operators = await this.prisma.user.findMany({
      where: {
        tenantId,
        ...NOT_LIMITED_STAFF,
        role: { in: ["OPERATOR", "TENANT_ADMIN"] },
        status: "ACTIVE",
      },
      select: { id: true, email: true },
    });
    const subject = `License submitted for review: ${categoryName}`;
    const body = `${who} submitted a ${categoryName} license for review. Approve or reject it on their customer record.`;
    for (const op of operators) {
      await this.notifications.sendToUser(op.id, { title: subject, body }).catch(() => {});
      if (op.email && !op.email.startsWith("no-email+")) {
        await this.email
          .send({
            tenantId: tenantId,
            to: op.email,
            subject: `${who} — ${subject}`,
            html: emailParagraph(escapeHtml(body)),
            text: body,
            layout: {
              heading: subject,
              footerNote: "You are getting this because you are an operator on this workspace.",
            },
          })
          .catch(() => {});
      }
    }
  }

  private async getOwned(customerId: string, authId: string) {
    const auth = await this.prisma
      .forTenant()
      .customerAuthorization.findUnique({ where: { id: authId }, omit: LICENSE_VISIBLE });
    if (!auth || auth.customerId !== customerId)
      throw new NotFoundException("Authorization not found");
    return auth;
  }

  private async log(
    user: JwtPayload,
    entityId: string,
    action: string,
    meta: Record<string, unknown>,
  ) {
    await this.audit.log({
      tenantId: this.prisma.getTenantId(),
      userId: user.sub,
      action: `regulated_authorization.${action}`,
      entityType: "CustomerAuthorization",
      entityId,
      meta,
    });
  }
}
