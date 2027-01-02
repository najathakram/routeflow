import { clearTenantInvoicePdfPointers } from "../invoices/invoice-pdf-pointer";
import { sellerDisplayName } from "../common/seller-display-name";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import * as bcrypt from "bcrypt";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { InjectQueue } from "@nestjs/bull";
import type { Queue } from "bull";
import {
  enqueueAddressRequest,
  RESEND_VERIFICATION_JOB,
  SIGNUP_MAIL_QUEUE,
} from "../common/address-request-queue";
import {
  DERIVED_JWT_AUDIENCES,
  DERIVED_JWT_LABELS,
  derivedJwtKey,
} from "../common/derived-jwt-key";
import { PrismaService } from "../prisma/prisma.service";
import { EncryptionService } from "../common/encryption.service";
import { StorageService } from "../storage/storage.service";
import { EmailService, type EmailSendResult } from "../email/email.service";
import { MAIL_WALL_HOLD_CODE } from "../email/recipient-wall";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { maskEmail } from "../messaging/messaging-deliveries.service";
import { verifyEmailMessage } from "../email/routeflow-mail";
import { RegisterTenantDto } from "./dto/register-tenant.dto";
import { IRS_SYSTEM_CATEGORIES } from "../bookkeeping/irs-categories.constant";
import { UpdateEmailConfigDto } from "./dto/update-email-config.dto";
import { UpdateGoogleOAuthConfigDto } from "./dto/update-google-oauth-config.dto";
import { UpdateBrandingDto } from "./dto/update-branding.dto";
import { compressImage } from "../storage/compress.util";
import { TRIAL_LENGTH_DAYS, planKeyFromEnum } from "../billing/plan-catalog.constants";
import { OwnerAlertService } from "../email/owner-alert.service";
import {
  forgetSignupLinkSend,
  hasRecentSignupLink,
  issueSignupLink,
  mayUseVerificationLink,
  waitingSignups,
} from "../auth/verification-link-eligibility";
import { assertSafeTextCell } from "../common/safe-text-cell";
import { isApprovedTestTenantSlug } from "../common/tenant-class.util";
import { SIGNUP_RESERVED_IDS } from "../common/workspace-id";
import { FALLBACK_ZONE } from "../common/tenant-time-zone";
import { assertValidTenantTimeZone } from "../system-config/tenant-timezone.writer";
import { createPendingFirstRun } from "../billing/first-run-marker";
import { newTenantConfigData, newTenantCostDisplay } from "./new-tenant-config";
import { sameAnyCase } from "../common/any-case";

export type SignupResendOptions = {
  /** Only this business. */
  tenantId?: string;
  /** The person asked for a new password. */
  forgot?: boolean;
  max?: number;
};

/** Usernames that are too generic or reserved to use as a tenant admin */
const RESERVED_USERNAMES = new Set([
  "admin",
  "root",
  "superadmin",
  "administrator",
  "system",
  "support",
  "help",
  "info",
  "demo",
  "owner",
  "staff",
  "operator",
  "driver",
  "customer",
  "test",
  "user",
  "manager",
]);

@Injectable()
export class TenantsService {
  private readonly logger = new Logger(TenantsService.name);
  private readonly emailVerifyKey: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly storage: StorageService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
    @Optional() private readonly ownerAlerts?: OwnerAlertService,
    // Optional so a positional construction in a script or spec still compiles; the module always registers it.
    @Optional() @InjectQueue(SIGNUP_MAIL_QUEUE) private readonly signupMailQueue?: Queue,
  ) {
    // Fails the boot on a missing or short secret (see derived-jwt-key.ts).
    this.emailVerifyKey = derivedJwtKey(
      DERIVED_JWT_LABELS.emailVerify,
      config.get<string>("jwt.secret") ?? "",
    );
  }

  async isUsernameAvailable(username: string): Promise<boolean> {
    if (RESERVED_USERNAMES.has(username.toLowerCase())) return false;
    const existing = await this.prisma.user.findFirst({
      where: { username: sameAnyCase(username) },
      select: { id: true },
    });
    return !existing;
  }

  async isSlugAvailable(slug: string): Promise<boolean> {
    if (SIGNUP_RESERVED_IDS.has(slug) || isApprovedTestTenantSlug(slug as unknown)) return false;
    const existing = await this.prisma.tenant.findUnique({ where: { slug } });
    return !existing;
  }

  async register(dto: RegisterTenantDto) {
    const { slug, businessName, adminEmail, adminUsername, adminPassword } = dto;
    assertSafeTextCell({ businessName }); // B956: the name is mirrored into a Customer row
    // SA-738: an explicit zone is ALWAYS written (never the column default): the client's, else UTC.
    const timezone = dto.timezone ? assertValidTenantTimeZone(dto.timezone) : FALLBACK_ZONE;

    if (SIGNUP_RESERVED_IDS.has(slug)) {
      throw new ConflictException(`Slug "${slug}" is reserved`);
    }

    // Row 195: the test-tenant slug patterns are reserved for the policy's own test tenants — a real
    // signup can never land on one (the protected-tenant guard and the test-tenant allow-lists key
    // on them). The message is deliberately neutral: it does not say why.
    // `as unknown`: the predicate would otherwise narrow `slug` to never on the false branch.
    if (isApprovedTestTenantSlug(slug as unknown)) {
      throw new BadRequestException(`Slug "${slug}" is not available`);
    }

    const slugTaken = await this.prisma.tenant.findUnique({ where: { slug } });
    if (slugTaken) {
      throw new ConflictException(`Slug "${slug}" is already taken`);
    }

    const trialEndsAt = new Date();
    trialEndsAt.setDate(trialEndsAt.getDate() + TRIAL_LENGTH_DAYS);
    const hashedPassword = await bcrypt.hash(adminPassword, 10);

    const result = await this.prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({
        data: { slug, name: businessName, status: "TRIAL", plan: "STARTER", trialEndsAt },
      });

      // B556: Tenant.plan is a legacy display shadow — MrrService actually gates MRR on
      // TenantSubscription.planKey (mrr.service.ts payingWhere). A tenant created here with no
      // subscription row drifts the two apart forever unless it later happens to pass through
      // the Change Plan / Activate Subscription admin actions, which is exactly the "shown as
      // paying, contributes $0 forever" shape B556 reports. Create the row now with planKey
      // resolved via the same total planKeyFromEnum() mapping every other consumer already
      // falls back to, so the two fields never start out of sync. No pricing is set here —
      // this tenant is a TRIAL and MrrService's payingWhere excludes non-ACTIVE tenants
      // regardless of planKey; only an explicit activation/plan action ever makes one paying.
      await tx.tenantSubscription.create({
        data: { tenantId: tenant.id, currentPlan: "STARTER", planKey: planKeyFromEnum("STARTER") },
      });

      await tx.tenantConfig.create({
        data: newTenantConfigData({ tenantId: tenant.id, businessName, timezone }),
      });
      await tx.policyValue.create({ data: newTenantCostDisplay(tenant.id) });
      // W1: the first question starts open for a public sign-up (no existing tenant holds this row).
      await createPendingFirstRun(tx, tenant.id);

      // Seed IRS Schedule C expense categories so new tenants have a curated
      // list to pick from immediately.
      await tx.expenseCategory.createMany({
        data: IRS_SYSTEM_CATEGORIES.map((c) => ({
          tenantId: tenant.id,
          name: c.name,
          code: c.code,
          isCustom: false,
        })),
        skipDuplicates: true,
      });

      const existingUser = await tx.user.findFirst({
        where: { tenantId: tenant.id, OR: [{ email: adminEmail }, { username: adminUsername }] },
      });
      if (existingUser) throw new BadRequestException("Email or username already in use");

      const user = await tx.user.create({
        data: {
          email: adminEmail,
          username: adminUsername,
          password: hashedPassword,
          role: "TENANT_ADMIN",
          // Keep INACTIVE until email is verified — prevents login until the
          // user clicks the verification link in their inbox.
          status: "INACTIVE",
          forcePasswordChange: false,
          tenantId: tenant.id,
        },
      });

      // B448: the live sign-up link row, written with the account. Its id rides the emailed JWT; a deactivation,
      // email change or role change burns it (revokeUserLinkTokens), so a deactivated admin cannot verify back in.
      const linkId = await issueSignupLink(tx, user.id);

      return { tenant, user, linkId };
    });

    // Generate a 24-hour email verification JWT and send it. Registration itself
    // must never fail over a mail-transport problem (the tenant+user rows are
    // already committed above), but a failed send used to be swallowed here with
    // NO trace anywhere: not logged, not reported to the caller, not visible to
    // the frontend — the account sat INACTIVE forever and the owner had no way
    // to tell a real delivery failure apart from "user hasn't checked their inbox
    // yet". emailSent now flows back to the controller response so the web
    // check-email page can warn instead of lying, and every failure is logged
    // with the reason `EmailService.send()` already computed.
    let emailSent = false;
    try {
      const webUrl = this.config.get<string>("WEB_URL") ?? "http://localhost:3001";
      const verifyToken = this.jwt.sign(
        {
          sub: result.user.id,
          tenantId: result.tenant.id,
          type: "email_verify",
          jti: result.linkId,
        },
        {
          secret: this.emailVerifyKey,
          audience: DERIVED_JWT_AUDIENCES.emailVerify,
          expiresIn: "24h",
        },
      );

      const verifyUrl = `${webUrl}/verify-email?token=${verifyToken}`;

      const mail = verifyEmailMessage({
        verifyUrl,
        webUrl,
        workspaceId: result.tenant.slug,
        businessName,
      });
      const sendResult = await this.email.send({
        tenantId: result.tenant.id,
        to: result.user.email,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        // email-connect-google PR-3: platform sender only — never a tenant mailbox/SMTP.
        senderClass: "platform",
      });
      emailSent = sendResult.delivered;
      if (!sendResult.delivered) {
        this.logger.error(
          `Verification email NOT delivered for new tenant "${result.tenant.slug}" ` +
            `(user ${result.user.id}, ${result.user.email}) — transport=${sendResult.transport} ` +
            `error=${sendResult.error ?? sendResult.smtpFallbackReason ?? "unknown"}. ` +
            `Account is INACTIVE until verified; the self-service resend-verification endpoint ` +
            `will hit the same failure until the underlying mail config is fixed.`,
        );
        this.ownerAlerts
          ?.verificationMailFailed(result.tenant.id, result.user.email)
          ?.catch(() => undefined);
      }
    } catch (err: any) {
      // EmailService.send() is documented to never throw for a delivery/config
      // problem — reaching here means something upstream of it broke (bad JWT
      // config, etc). Log it just as loudly; a swallowed exception here is
      // exactly how this class of outage went unnoticed before.
      this.logger.error(
        `Failed to send verification email for new tenant "${result.tenant.slug}" ` +
          `(user ${result.user.id}, ${result.user.email}): ${err?.message ?? err}`,
      );
      this.ownerAlerts
        ?.verificationMailFailed(result.tenant.id, result.user.email)
        ?.catch(() => undefined);
    }
    if (!emailSent) await this.forgetSend(result.linkId);

    return {
      tenant: {
        id: result.tenant.id,
        slug: result.tenant.slug,
        name: result.tenant.name,
        trialEndsAt: result.tenant.trialEndsAt,
      },
      user: {
        id: result.user.id,
        username: result.user.username,
        email: result.user.email,
      },
      emailSent,
    };
  }

  /**
   * Queues the request and returns true. The lookup, the link and the send run in `sendVerificationAgain`. Only a
   * string is queued (anything else becomes an empty one), cut to 320 characters.
   */
  async resendVerification(email: string): Promise<boolean> {
    const address = typeof email === "string" ? email.slice(0, 320) : "";
    await enqueueAddressRequest(
      this.signupMailQueue,
      RESEND_VERIFICATION_JOB,
      { email: address },
      this.logger,
    );
    return true;
  }

  /**
   * Sends a new verification link to every sign-up still waiting on this address (`waitingSignups`), each in its own
   * transaction, so one failure never keeps the others from theirs. Runs in the background job. Returns whether any
   * mail was delivered; nobody waiting is the same silent false as an unknown address.
   */
  async sendVerificationAgain(
    email: string,
    { tenantId, forgot, max = 5 }: SignupResendOptions = {},
  ): Promise<boolean> {
    let sent = false;
    for (const user of await waitingSignups(this.prisma, email, max, tenantId)) {
      if (!user.tenant) continue;
      try {
        const account = { ...user, tenant: user.tenant };
        const mail = await this.mailNewSignupLink(account, { publicRequest: true, forgot });
        if (mail?.delivered) sent = true;
      } catch (err) {
        this.logger.error(`Could not send user ${user.id} a new link: ${(err as Error).name}`);
      }
    }
    return sent;
  }

  /**
   * W-2918: the back office sends the sign-up link again for ONE business, by its id and the admin's id, and hears what
   * really happened. An admin somebody turned off is refused.
   */
  async resendSignupEmail(
    tenantId: string,
    userId: string,
  ): Promise<
    | { sent: true; emailTo: string }
    | { sent: false; reason: "not-delivered" | "test-business" | "confirmed" }
  > {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, tenantId, role: "TENANT_ADMIN", deletedAt: null },
      include: { tenant: { select: { id: true, name: true, slug: true } } },
    });
    if (!user?.tenant) {
      throw new NotFoundException({
        code: API_ERROR_CODES.TENANT_ADMIN_NOT_FOUND,
        message: "That admin was not found for this business.",
      });
    }
    const mail = await this.mailNewSignupLink({ ...user, tenant: user.tenant });
    if (mail?.delivered) return { sent: true, emailTo: maskEmail(user.email) };
    if (mail) {
      const held = mail.holdCode === MAIL_WALL_HOLD_CODE;
      return { sent: false, reason: held ? "test-business" : "not-delivered" };
    }
    const now = await this.prisma.user.findUnique({ where: { id: user.id } });
    if (now?.status === "ACTIVE") return { sent: false, reason: "confirmed" };
    throw new ConflictException({
      code: API_ERROR_CODES.ADMIN_NOT_ACTIVE,
      message: "This admin account is turned off.",
    });
  }

  /**
   * One new sign-up link for one waiting account, mailed to the address on the account. Null: the account is not
   * waiting any more, or (public request) got a link in the last two minutes: nothing issued, nothing sent. A failed
   * send is logged and answered as not delivered.
   */
  private async mailNewSignupLink(
    user: {
      id: string;
      username: string;
      email: string;
      tenant: { id: string; name: string; slug: string };
    },
    { publicRequest, forgot }: { publicRequest?: boolean; forgot?: boolean } = {},
  ): Promise<Pick<EmailSendResult, "delivered" | "holdCode"> | null> {
    // B448: a resend writes one more link row, its id in the JWT; earlier links work until one is opened.
    // The account row is locked and the test re-run inside the transaction: a deactivation writes the same row and
    // burns the links in its own transaction, so the two serialize and a resend can never mint a row after the burn.
    const linkId = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${user.id} FOR UPDATE`;
      const locked = await tx.user.findUnique({ where: { id: user.id } });
      if (!locked || locked.deletedAt || !(await mayUseVerificationLink(tx, locked))) return null;
      if (publicRequest && (await hasRecentSignupLink(tx, user.id))) return null;
      return issueSignupLink(tx, user.id);
    });
    if (!linkId) return null;

    try {
      const webUrl = this.config.get<string>("WEB_URL") ?? "http://localhost:3001";
      const verifyToken = this.jwt.sign(
        { sub: user.id, tenantId: user.tenant.id, type: "email_verify", jti: linkId },
        {
          secret: this.emailVerifyKey,
          audience: DERIVED_JWT_AUDIENCES.emailVerify,
          expiresIn: "24h",
        },
      );

      const verifyUrl = `${webUrl}/verify-email?token=${verifyToken}`;

      const mail = verifyEmailMessage({
        verifyUrl,
        webUrl,
        workspaceId: user.tenant.slug,
        businessName: user.tenant.name,
        resendFor: { username: user.username },
        forgot,
      });
      const sendResult = await this.email.send({
        tenantId: user.tenant.id,
        to: user.email,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        // email-connect-google PR-3: platform sender only — never a tenant mailbox/SMTP.
        senderClass: "platform",
      });
      if (!sendResult.delivered) {
        this.logger.error(
          `Resend-verification email NOT delivered for tenant "${user.tenant.slug}" ` +
            `(user ${user.id}) — transport=${sendResult.transport} ` +
            `error=${sendResult.error ?? sendResult.smtpFallbackReason ?? "unknown"}.`,
        );
        await this.forgetSend(linkId);
      }
      return sendResult;
    } catch (err: any) {
      this.logger.error(
        `Failed to resend verification email for tenant "${user.tenant.slug}" ` +
          `(user ${user.id}): ${err?.message ?? err}`,
      );
      await this.forgetSend(linkId);
      return { delivered: false };
    }
  }

  /** A mail that didn't go out must not hold the next press back. Best-effort: it never fails the request. */
  private async forgetSend(linkId: string): Promise<void> {
    await forgetSignupLinkSend(this.prisma, linkId).catch((err: Error) =>
      this.logger.warn(`Could not clear a failed sign-up mail: ${err.name}`),
    );
  }

  /** By Workspace ID for the public doors; by tenant id for a signed-in person, whose token may hold an old ID. */
  async getBranding(key: string | { id: string }) {
    const tenant = await this.prisma.tenant.findUnique({
      where: typeof key === "string" ? { slug: key } : key,
      include: { config: true },
    });

    if (!tenant || tenant.deletedAt || tenant.status === "CANCELLED") return null;

    return {
      slug: tenant.slug,
      businessName: sellerDisplayName(tenant.config, tenant),
      primaryColor: tenant.config?.primaryColor ?? null,
      logoKey: tenant.config?.logoKey ?? null,
    };
  }

  // ─── Email config (TENANT_ADMIN only) ────────────────────────────────────────

  async getEmailConfig(tenantId: string) {
    const cfg = await this.prisma.tenantConfig.findFirst({ where: { tenantId } });
    if (!cfg) throw new NotFoundException("Tenant config not found");
    return {
      smtpHost: cfg.smtpHost,
      smtpPort: cfg.smtpPort,
      smtpSecure: cfg.smtpSecure,
      smtpUser: cfg.smtpUser,
      smtpPasswordSet: !!cfg.smtpPassword,
      smtpFromName: cfg.smtpFromName,
      smtpFromEmail: cfg.smtpFromEmail,
    };
  }

  async updateEmailConfig(tenantId: string, dto: UpdateEmailConfigDto) {
    const cfg = await this.prisma.tenantConfig.findFirst({ where: { tenantId } });
    if (!cfg) throw new NotFoundException("Tenant config not found");

    const data: any = {};
    if (dto.smtpHost !== undefined) data.smtpHost = dto.smtpHost;
    if (dto.smtpPort !== undefined) data.smtpPort = dto.smtpPort;
    if (dto.smtpSecure !== undefined) data.smtpSecure = dto.smtpSecure;
    if (dto.smtpUser !== undefined) data.smtpUser = dto.smtpUser;
    if (dto.smtpPassword !== undefined) {
      data.smtpPassword = dto.smtpPassword ? this.encryption.encrypt(dto.smtpPassword) : null;
    }
    if (dto.smtpFromName !== undefined) data.smtpFromName = dto.smtpFromName;
    if (dto.smtpFromEmail !== undefined) data.smtpFromEmail = dto.smtpFromEmail;

    // Credential-exfil guard (mirrors SettingsController.updateEmailSettings): the stored
    // password belongs to a specific mailbox+server. If the host or user CHANGES without a
    // new password, CLEAR the stored one — never silently replay a saved credential against
    // a different server (a hostile/typo'd host would otherwise receive the tenant's real
    // password on the next send). A blank/omitted password with an unchanged mailbox keeps
    // the existing credential.
    const changingHost = dto.smtpHost !== undefined && dto.smtpHost !== cfg.smtpHost;
    const changingUser = dto.smtpUser !== undefined && dto.smtpUser !== cfg.smtpUser;
    const settingPassword = dto.smtpPassword !== undefined && dto.smtpPassword !== "";
    if ((changingHost || changingUser) && !settingPassword) {
      data.smtpPassword = null;
    }

    await this.prisma.tenantConfig.update({ where: { tenantId }, data });
    return this.getEmailConfig(tenantId);
  }

  // ─── Google OAuth config (TENANT_ADMIN only) ────────────────────────────────

  async getGoogleOAuthConfig(tenantId: string) {
    const cfg = await this.prisma.tenantGoogleOAuth.findFirst({ where: { tenantId } });
    if (!cfg) return { clientId: null, clientSecretSet: false, callbackUrl: null, enabled: false };
    return {
      clientId: cfg.clientId,
      clientSecretSet: !!cfg.clientSecret,
      callbackUrl: cfg.callbackUrl,
      enabled: cfg.enabled,
    };
  }

  async updateGoogleOAuthConfig(tenantId: string, dto: UpdateGoogleOAuthConfigDto) {
    const data: any = {};
    if (dto.clientId !== undefined) data.clientId = dto.clientId;
    if (dto.clientSecret !== undefined) {
      data.clientSecret = dto.clientSecret ? this.encryption.encrypt(dto.clientSecret) : null;
    }
    if (dto.callbackUrl !== undefined) data.callbackUrl = dto.callbackUrl;
    if (dto.enabled !== undefined) data.enabled = dto.enabled;

    await this.prisma.tenantGoogleOAuth.upsert({
      where: { tenantId },
      create: { tenantId, ...data },
      update: data,
    });
    return this.getGoogleOAuthConfig(tenantId);
  }

  // ─── Branding config (TENANT_ADMIN only) ─────────────────────────────────────

  async updateBranding(tenantId: string, dto: UpdateBrandingDto) {
    const cfg = await this.prisma.tenantConfig.findFirst({ where: { tenantId } });
    if (!cfg) throw new NotFoundException("Tenant config not found");
    assertSafeTextCell({ businessName: dto.businessName }, { businessName: cfg.businessName });

    const data: any = {};
    if (dto.businessName !== undefined) data.businessName = dto.businessName;
    if (dto.primaryColor !== undefined) data.primaryColor = dto.primaryColor;

    const updated = await this.prisma.tenantConfig.update({ where: { tenantId }, data });

    // Any branding change (name or color) means cached invoice PDFs are out
    // of date — clear their stored pdfUrl so the next download regenerates
    // against the new branding. New invoices already pull live tenant config
    // at render time.
    const brandingChanged =
      (dto.businessName !== undefined && dto.businessName !== cfg.businessName) ||
      (dto.primaryColor !== undefined && dto.primaryColor !== cfg.primaryColor);
    if (brandingChanged) {
      await this.invalidateInvoicePdfCache(tenantId);
    }

    // Resolve logoUrl if a logo is stored
    const logoUrl = updated.logoKey ? await this.storage.presignedUrl(updated.logoKey) : null;

    return {
      businessName: updated.businessName,
      primaryColor: updated.primaryColor,
      logoKey: updated.logoKey,
      logoUrl,
    };
  }

  /** Resolve a stored logoKey to a presigned (or local) URL. */
  async getLogoUrl(logoKey: string): Promise<string> {
    return this.storage.presignedUrl(logoKey);
  }

  async uploadLogo(
    tenantId: string,
    file: Express.Multer.File,
  ): Promise<{ logoKey: string; logoUrl: string }> {
    const compressed = await compressImage(file.buffer, file.mimetype, 512);
    const key = `tenants/${tenantId}/logo.${compressed.ext}`;

    await this.storage.upload(key, compressed.buffer, compressed.mimeType);
    await this.prisma.tenantConfig.update({ where: { tenantId }, data: { logoKey: key } });

    // The tenant's logo just changed — flush every cached invoice PDF so the
    // next download for any invoice (new or old) re-renders with the new logo.
    await this.invalidateInvoicePdfCache(tenantId);

    const logoUrl = await this.storage.presignedUrl(key);
    return { logoKey: key, logoUrl };
  }

  /**
   * Clear the cached `pdfUrl` on every invoice for this tenant so the next
   * `InvoicePdfService.getOrGenerate(id)` call regenerates the PDF instead of
   * returning the stale cached copy. The actual PDF objects in storage are
   * left in place — they get overwritten at the same key on regeneration.
   *
   * Called whenever something visible on the PDF changes at the tenant level
   * (logo, business name, primary color). Invoice-level edits already mark
   * the invoice "dirty" through their own flows.
   */
  private async invalidateInvoicePdfCache(tenantId: string): Promise<void> {
    await clearTenantInvoicePdfPointers(this.prisma, tenantId); // row 502: no updatedAt bump
  }
}
