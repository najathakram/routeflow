/**
 * W-2916: the back office changes a business's Workspace ID while nothing outside the business carries it yet:
 * no customers (the walk-in customer aside), orders, invoices or buyer links. Customer links and printed codes
 * hold the ID, so a used business is refused. An ID held by a DELETED business that passes the same test is freed
 * in the same transaction. The slug is stored on Tenant only; the platform's mirror customer keys on tenant id.
 * The rename ends the business's saved sessions, so everyone signs in once with the new ID.
 */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { TenantClass, type Prisma } from "@prisma/client";
import { AuditService } from "../audit/audit.service";
import { revokeUserSessions } from "../auth/link-token-revocation";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { isInternalEmail } from "../common/internal-email";
import { ALL_RESERVED_IDS, WORKSPACE_ID_SHAPE } from "../common/workspace-id";
import { AppConfig } from "../config/configuration";
import { NOT_WALK_IN_WHERE } from "../customers/walk-in-protected";
import { EmailService } from "../email/email.service";
import { routeflowNotice } from "../email/routeflow-mail";
import { PrismaService } from "../prisma/prisma.service";
import { classifyTenantSlug } from "../tenant/tenant-class";
import { maskEmail } from "../users/email-change";
import { AdminAuditAction, ADMIN_AUDIT_ENTITY } from "./audit-actions.constant";
import { isPublicWebBase } from "./platform-admin.service";

const taken = (slug: string) =>
  new ConflictException({
    statusCode: 409,
    code: API_ERROR_CODES.WORKSPACE_ID_TAKEN,
    message: `Another business uses ${slug}. Try another ID.`,
  });

/** `reason` lets the web word the refusal without printing this message. */
const notAllowed = (reason: "shape" | "reserved" | "test", message: string) =>
  new BadRequestException({
    statusCode: 400,
    code: API_ERROR_CODES.WORKSPACE_ID_INVALID,
    reason,
    message,
  });

/** True when anything that carries the Workspace ID outside the business may exist. */
async function businessWasUsed(tx: Prisma.TransactionClient, tenantId: string): Promise<boolean> {
  const counts = await Promise.all([
    tx.customer.count({ where: { tenantId, ...NOT_WALK_IN_WHERE } }),
    tx.order.count({ where: { tenantId } }),
    tx.invoice.count({ where: { tenantId } }),
    tx.customerLink.count({ where: { tenantId } }),
  ]);
  return counts.some((n) => n > 0);
}

@Injectable()
export class WorkspaceIdService {
  private readonly logger = new Logger(WorkspaceIdService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
  ) {}

  async change(tenantId: string, wanted: string, adminId: string | null, dryRun = false) {
    const slug = wanted.trim().toLowerCase();
    let done: { from: string; freed: { id: string; slug: string } | null } | null = null;
    try {
      done = await this.prisma.$transaction(async (tx) => {
        // The row lock also holds back a first customer or order: their foreign key waits for it.
        await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE`;
        const tenant = await tx.tenant.findUnique({
          where: { id: tenantId },
          select: { slug: true, deletedAt: true },
        });
        if (!tenant || tenant.deletedAt) {
          throw new NotFoundException(`Tenant ${tenantId} not found`);
        }
        if (slug === tenant.slug) return null;
        if (!WORKSPACE_ID_SHAPE.test(slug)) {
          throw notAllowed(
            "shape",
            "Use 3 to 30 lowercase letters, numbers or hyphens, starting with a letter or number.",
          );
        }
        if (ALL_RESERVED_IDS.has(slug)) {
          throw notAllowed("reserved", `${slug} is reserved. Try another ID.`);
        }
        const cls = classifyTenantSlug(tenant.slug);
        if (classifyTenantSlug(slug) !== cls) {
          throw notAllowed(
            "test",
            "Test names are only for test businesses, and a test business keeps one. Try another ID.",
          );
        }
        if (await businessWasUsed(tx, tenantId)) {
          throw new ConflictException({
            statusCode: 409,
            code: API_ERROR_CODES.WORKSPACE_ID_BUSINESS_IN_USE,
            message:
              "This business already has customers or orders, so changing the ID would break their links. This isn't available yet.",
          });
        }
        const holder = await tx.tenant.findUnique({
          where: { slug },
          select: { id: true, deletedAt: true },
        });
        if (holder && (!holder.deletedAt || (await businessWasUsed(tx, holder.id)))) {
          throw taken(slug);
        }
        if (dryRun) return null;
        // A freed test business keeps a test name, so the test-only cleanup scripts still take it.
        const freed = holder && {
          id: holder.id,
          slug: `${cls === TenantClass.TEST ? "qa-" : ""}retired-${holder.id.slice(0, 8)}`,
        };
        if (freed) {
          await tx.tenant.update({ where: { id: freed.id }, data: { slug: freed.slug } });
        }
        await tx.tenant.update({ where: { id: tenantId }, data: { slug } });
        const users = await tx.user.findMany({ where: { tenantId }, select: { id: true } });
        for (const { id } of users) await revokeUserSessions(tx, id);
        return { from: tenant.slug, freed };
      });
    } catch (err) {
      // Two saves for one ID: the unique index picks the winner.
      if ((err as { code?: unknown } | null)?.code === "P2002") throw taken(slug);
      throw err;
    }
    if (!done) return { slug, changed: false, emailedTo: [] as string[] };

    await this.audit.log({
      tenantId,
      userId: adminId,
      action: AdminAuditAction.TENANT_WORKSPACE_ID_CHANGED,
      entityType: ADMIN_AUDIT_ENTITY,
      entityId: tenantId,
      meta: {
        platformAdmin: true,
        from: done.from,
        to: slug,
        ...(done.freed ? { freedTenantId: done.freed.id } : {}),
      },
    });
    if (done.freed) {
      await this.audit.log({
        tenantId: done.freed.id,
        userId: adminId,
        action: AdminAuditAction.TENANT_WORKSPACE_ID_CHANGED,
        entityType: ADMIN_AUDIT_ENTITY,
        entityId: done.freed.id,
        meta: {
          platformAdmin: true,
          from: slug,
          to: done.freed.slug,
          why: "Deleted unused business: its ID was freed for another business",
          freedFor: tenantId,
        },
      });
    }
    return { slug, changed: true, emailedTo: await this.tellAdmins(tenantId, slug) };
  }

  /**
   * Mails the new ID to the admins whose address is confirmed: ACTIVE, with no sign-up link still waiting.
   * Never throws (the ID has changed already); returns the masked addresses a mail really left for.
   */
  private async tellAdmins(tenantId: string, slug: string): Promise<string[]> {
    const sent: string[] = [];
    try {
      const webBase = (
        this.config.get<AppConfig["urls"]>("urls")?.web ?? "http://localhost:3001"
      ).replace(/\/+$/, "");
      // In production a localhost base would hand out a dead button: the back office reads the ID out instead.
      if (process.env.NODE_ENV === "production" && !isPublicWebBase(webBase)) return sent;
      const admins = await this.prisma.user.findMany({
        where: {
          tenantId,
          role: "TENANT_ADMIN",
          status: "ACTIVE",
          deletedAt: null,
          emailVerificationTokens: { none: { usedAt: null } },
        },
        select: { email: true },
      });
      const mail = routeflowNotice({
        subject: `Your Workspace ID is now ${slug}`,
        heading: `Your Workspace ID is now ${slug}`,
        lines: [
          ["Use ", { b: slug }, " the next time you sign in."],
          "Your username and password are the same. Nothing else changed.",
        ],
        cta: { label: "Sign in", url: `${webBase}/login?workspace=${slug}` },
        why: "You are getting this because you are an admin of this business.",
      });
      for (const { email } of admins) {
        if (!email || isInternalEmail(email)) continue;
        const r = await this.email.sendPlatform({ to: email, tenantId, ...mail });
        if (r.delivered) sent.push(maskEmail(email));
      }
    } catch (err) {
      this.logger.error(
        `Workspace ID mail failed for tenant ${tenantId}: ${(err as Error).message}`,
      );
    }
    return sent;
  }
}
