import { clearTenantInvoicePdfPointers } from "../invoices/invoice-pdf-pointer";
import { assertNoRegulatedRecords } from "./financial-wipe-guard";
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Patch,
  Post,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import {
  changeProductLines,
  parseProductTotalsPlaces,
  PRODUCT_TOTALS_PLACES,
  taxPercentPrecisionError,
} from "@routeflow/pricing";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { SystemConfigService } from "./system-config.service";
import { assertTenantWritable } from "./setting-editable-by";
import { secretPreview } from "../common/secret-at-rest";
import { auditAiKeyChange } from "../common/claude-api-key";
import { UpdateAnthropicKeyDto } from "./dto/update-anthropic-key.dto";
import { PrismaService } from "../prisma/prisma.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { isInvoiceLed } from "../invoices/invoice-led";
import { EmailService } from "../email/email.service";
import { UpdateRouteSettingsDto } from "./dto/update-route-settings.dto";
import { UpdateInvoiceSettingsDto } from "./dto/update-invoice-settings.dto";
import { RemittanceConfigDto } from "./dto/remittance-config.dto";
import { PricingTierLabelsDto } from "./dto/pricing-tier-labels.dto";
import { ClearFinancialDataDto } from "./dto/clear-financial-data.dto";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { FALLBACK_ZONE, TENANT_ZONE_SELECT, zoneFromConfig } from "../common/tenant-time-zone";
import { changeTenantTimeZone, prepareTenantTimeZoneChange } from "./tenant-timezone.writer";
import { QuickKeysSettingsService } from "./quick-keys-settings.service";
import { sanitizeReceiptFooter } from "./receipt-footer";
import { writeAuditEvent } from "../audit/audit-event";
import { requestAuditActor } from "../audit/request-actor";
import {
  NAV_LAYOUT_CONFIG_KEY,
  parseNavLayoutSettings,
  readPreviousNavLayout,
  writeNavLayout,
} from "./nav-layout-settings";
import { listColumnsKey, readListColumns, UpdateListColumnsDto } from "./list-columns-settings";

import { RequirePermission, PermissionBase } from "../auth/permissions/permission.decorators";
import {
  ACCOUNT_BALANCE_MODE_KEY,
  ACCOUNT_BALANCE_PLACE_KEY,
  INVOICE_LAYOUT_KEYS,
  INVOICE_TEXT_KEYS,
  LINE_GROUPING_SEED_KEY,
  readInvoiceLayout,
  PRODUCT_LINES_KEY,
  PRODUCT_TOTALS_PLACES_KEY,
} from "../invoices/invoice-layout";
import { readLineGroupingSeed } from "../invoices/invoice-line-grouping";
import { LIST_DEFAULT_PAGE_SIZE_CONFIG_KEY, parseListPageSize } from "./list-page-size";
import { LIST_KIT_ROLLOUT_CONFIG_KEY } from "./list-kit-rollout";
import { INVOICE_START_MODE_CONFIG_KEY, parseInvoiceStartMode } from "./invoice-start-mode";
import {
  INVOICE_CC_AUTOMATIC_CONFIG_KEY,
  INVOICE_CC_RECIPIENTS_CONFIG_KEY,
  readCcAutomaticSends,
  readStoredCcRecipients,
  validateCcRecipients,
} from "./invoice-cc";
import { deleteTenantRefundsInTx } from "../refunds/refund-writer";
import { detachTenantCollectionsRows } from "../collections/collections-rows-lifecycle";
// RF-213: serve under both /settings and /tenant/settings so the frontend
// calling the latter doesn't get a 404 while the operator app uses /settings.
@Controller(["settings", "tenant/settings"])
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class SettingsController {
  constructor(
    private readonly svc: SystemConfigService,
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly quickKeys: QuickKeysSettingsService,
    @Optional() private readonly featureConfig?: FeatureConfigService,
  ) {}

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get()
  async getSettings() {
    const all = await this.svc.getAll("settings.");

    // Source businessName from TenantConfig (set by super admin, read-only for tenant)
    const tenantId = this.prisma.getTenantId();
    let businessName = all["settings.businessName"] ?? "";
    let ownerName = all["settings.ownerName"] ?? "";
    let accountEmail = all["settings.email"] ?? "";
    let customerEmail = "";
    let invoiceNotes = "";
    let invoiceTerms = "";

    // Address / phone resolved below (TenantConfig takes precedence over SystemConfig)
    let street = all["settings.street"] ?? "";
    let city = all["settings.city"] ?? "";
    let state = all["settings.state"] ?? "";
    let zip = all["settings.zip"] ?? "";
    let phone = all["settings.phone"] ?? "";
    // The business's own IANA zone: the web uses it to place "this week" (Sunday 00:00 local) for the
    // shipping cards and the orders week view. SA-738: the RESOLVED zone (the one resolver), so it is
    // always valid and always the same zone the counter windows use; UTC when there is no usable zone.
    let timezone: string = FALLBACK_ZONE;

    if (tenantId) {
      const config = await this.prisma.tenantConfig.findUnique({
        where: { tenantId },
        select: {
          businessName: true,
          ownerName: true,
          customerEmail: true,
          addressLine1: true,
          city: true,
          state: true,
          zip: true,
          phone: true,
          invoiceNotes: true,
          invoiceTerms: true,
          ...TENANT_ZONE_SELECT,
        },
      });
      timezone = zoneFromConfig(config, { tenantId }).zone;
      if (config?.businessName) businessName = config.businessName;
      if (config?.ownerName) ownerName = config.ownerName;
      if (config?.customerEmail) customerEmail = config.customerEmail;
      // Address from TenantConfig overrides any legacy SystemConfig values
      if (config?.addressLine1 != null) street = config.addressLine1;
      if (config?.city != null) city = config.city;
      if (config?.state != null) state = config.state;
      if (config?.zip != null) zip = config.zip;
      if (config?.phone != null) phone = config.phone;
      if (config?.invoiceNotes != null) invoiceNotes = config.invoiceNotes;
      if (config?.invoiceTerms != null) invoiceTerms = config.invoiceTerms;

      // If account email is not explicitly set in system config, source it from
      // the TENANT_ADMIN user's email — this is the email used when the tenant
      // was created and serves as the primary account identifier.
      if (!accountEmail) {
        const admin = await this.prisma.forTenant().user.findFirst({
          where: { tenantId, role: UserRole.TENANT_ADMIN, deletedAt: null },
          select: { email: true },
        });
        if (admin?.email) accountEmail = admin.email;
      }
    }

    const layout = await readInvoiceLayout(this.svc);
    return {
      businessName,
      ownerName,
      phone,
      email: accountEmail,
      customerEmail,
      street,
      city,
      state,
      zip,
      taxRate: all["settings.taxRate"] != null ? parseFloat(all["settings.taxRate"]) : 0,
      logoUrl: all["settings.logoUrl"] ?? null,
      // SA-762r F6: the counter receipt's footer line ("" when the tenant has not set one).
      receiptFooter: all["settings.receiptFooter"] ?? "",
      // the invoices' own switch (Settings > Invoices): the live receipt and the reprint follow it like the emailed receipt
      hideOriginalPrice: layout.hideOriginalPrice,
      productTotalsPlaces: layout.productTotalsPlaces, // W-2719: every staff screen reads it here
      invoiceNotes,
      invoiceTerms,
      timezone,
      // SA-747: the counter quick keys (pins, hides, window, cap), defaults filled; a corrupt value is the defaults.
      quickKeys: this.quickKeys.fromAll(all),
      // SA-1209: the sidebar layout, defaults filled; a missing or corrupt value is the default. Every staff role reads it here.
      navLayout: parseNavLayoutSettings(all[NAV_LAYOUT_CONFIG_KEY]),
      // W-2855: the columns the business hides per list; every staff screen reads it here.
      listColumns: readListColumns(all),
      // IF-9b: the business's default rows per page on lists; null when unset or not an allowed size (lists use 20).
      listDefaultPageSize: parseListPageSize(await this.svc.get(LIST_DEFAULT_PAGE_SIZE_CONFIG_KEY)),
      // W-1374 P-61d: the business's list kit rollout map, the RAW stored string (null when unset). Not parsed
      // here on purpose: the one parser is `parseListKitRollout` in @routeflow/types (the web reads it), and api
      // runtime code may not import that package. Rides the settings.* batch read above; nothing writes it yet.
      listKitRollout: all[LIST_KIT_ROLLOUT_CONFIG_KEY] ?? null,
      // IF-1b: what web /invoices/new opens on; `chooser` when unset or not a known mode.
      invoiceStartMode:
        parseInvoiceStartMode(await this.svc.get(INVOICE_START_MODE_CONFIG_KEY)) ?? "chooser",
      // IF-8b: the business CC list on invoice emails (0-3 addresses) and whether automatic sends carry it (default off).
      invoiceCcRecipients: readStoredCcRecipients(
        await this.svc.get(INVOICE_CC_RECIPIENTS_CONFIG_KEY),
      ),
      invoiceCcAutomaticSends: readCcAutomaticSends(
        await this.svc.get(INVOICE_CC_AUTOMATIC_CONFIG_KEY),
      ),
      // W-2557: a read-only copy of the invoice-led switch, for the web's display key (PATCH stores named fields only)
      invoiceLed: await isInvoiceLed(this.featureConfig, tenantId),
    };
  }

  @RequirePermission("FINANCE")
  @Patch()
  async updateSettings(@Body() dto: Record<string, unknown>, @CurrentUser() user?: JwtPayload) {
    // B1188: these two used to be accepted here and silently dropped (neither is stored by this
    // endpoint). Refuse them loudly, before ANY write, naming where each really lives.
    if (dto.invoicePrefix !== undefined) {
      throw new BadRequestException(
        "invoicePrefix is not saved by PATCH /settings. Change the invoice prefix in Settings > Invoicing > Invoice Numbering (PUT /import/numbering/INVOICE).",
      );
    }
    if (dto.paymentDueDays !== undefined) {
      throw new BadRequestException(
        "paymentDueDays is not saved by PATCH /settings. Payment terms are the invoice default terms: set defaultTerms via PATCH /settings/invoice (Due on Receipt, Net 7, Net 15, Net 30, Net 45, Net 60, Net 90, or a custom Net N of 1 to 365 days).",
      );
    }
    // SA-1209: the sidebar layout has its own TENANT_ADMIN route; this FINANCE-level write must not be a second way in.
    if (dto.navLayout !== undefined || dto[NAV_LAYOUT_CONFIG_KEY] !== undefined) {
      throw new BadRequestException(
        "navLayout is not saved by PATCH /settings. A tenant admin saves the sidebar layout with PATCH /settings/nav-layout.",
      );
    }
    // B1231: same story. The profile form sent these two and the save said "saved" while nothing changed.
    if (dto.businessName !== undefined) {
      throw new BadRequestException(
        "businessName is not saved by PATCH /settings. A tenant admin changes the business name with PUT /tenants/me/config/branding.",
      );
    }
    if (dto.email !== undefined) {
      throw new BadRequestException(
        "email is not saved by PATCH /settings. The account email is the account admin's sign-in email and is not editable here.",
      );
    }
    // taxRate is stored as a PERCENT (0-100); a direct API call can otherwise
    // bypass the web form's min(0).max(100) and store an out-of-range value
    // that later gets divided by 100 into a fraction (see common/tax-rate.ts).
    if (dto.taxRate !== undefined) {
      const n = Number(dto.taxRate);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        throw new BadRequestException("Tax rate must be between 0 and 100 (percent)");
      }
      // R5-1 (SA-814 §3): a percent carries at most 4 decimals (the 6-dp line fraction), 400 beyond that.
      // Review Q5: a rate equal to the tenant's stored one passes whatever its decimals; only a CHANGED rate is capped.
      const precision =
        taxPercentPrecisionError(dto.taxRate) === null
          ? null
          : taxPercentPrecisionError(dto.taxRate, await this.svc.get("settings.taxRate"));
      if (precision) throw new BadRequestException(precision);
    }

    // SA-738 R16-4: `timezone` is TENANT_ADMIN only (403) and must be an IANA zone (400), checked
    // before ANY field is written.
    const newZone =
      dto.timezone !== undefined ? prepareTenantTimeZoneChange(user, dto.timezone) : undefined;

    // SA-747: `quickKeys` is validated (shape, caps, and that every id is this tenant's product) BEFORE any
    // write of this request, so a bad value rejects the whole request and nothing is half-applied.
    const quickKeys =
      dto.quickKeys !== undefined ? await this.quickKeys.prepare(dto.quickKeys) : undefined;

    // SA-762r F6: receiptFooter is checked (and stripped) BEFORE any write, like taxRate above, and only ever
    // lands in the CALLER'S tenant: with no tenant context SystemConfigService.set would write an unscoped row.
    let receiptFooter: string | undefined;
    if (dto.receiptFooter !== undefined) {
      if (!this.prisma.getTenantId()) {
        throw new ForbiddenException(
          "receiptFooter is saved per business; no business is selected",
        );
      }
      receiptFooter = sanitizeReceiptFooter(dto.receiptFooter);
    }

    // IF-9b: the list page size default is one of the allowed sizes, checked before ANY write, and only ever lands
    // in the caller's own business (with no tenant context SystemConfigService.set would write an unscoped row).
    let listDefaultPageSize: number | undefined;
    if (dto.listDefaultPageSize !== undefined) {
      if (!this.prisma.getTenantId()) {
        throw new ForbiddenException(
          "listDefaultPageSize is saved per business; no business is selected",
        );
      }
      const size = parseListPageSize(dto.listDefaultPageSize);
      if (size === null) {
        throw new BadRequestException("listDefaultPageSize must be one of 10, 20, 50, 100");
      }
      listDefaultPageSize = size;
    }

    // IF-1b: the invoice start mode is a tenant admin's choice (403 for anyone else), `chooser` or `sale` (400 for
    // anything else), and only ever lands in the caller's own business; all checked before ANY write.
    let invoiceStartMode: string | undefined;
    if (dto.invoiceStartMode !== undefined) {
      if (user?.role !== UserRole.TENANT_ADMIN && user?.role !== UserRole.SUPER_ADMIN) {
        throw new ForbiddenException("Only a tenant admin can choose how a new invoice starts");
      }
      if (!this.prisma.getTenantId()) {
        throw new ForbiddenException(
          "invoiceStartMode is saved per business; no business is selected",
        );
      }
      const mode = parseInvoiceStartMode(dto.invoiceStartMode);
      if (mode === null)
        throw new BadRequestException("invoiceStartMode must be chooser, sale or invoices_only");
      invoiceStartMode = mode;
    }

    // IF-8b: the invoice CC list and its automatic-sends switch are a tenant admin's (403 for anyone else), every address
    // valid, repeats collapsed, at most 3 (400); only ever in the caller's own business; all checked before ANY write.
    let invoiceCcRecipients: string[] | undefined;
    let invoiceCcAutomaticSends: boolean | undefined;
    if (dto.invoiceCcRecipients !== undefined || dto.invoiceCcAutomaticSends !== undefined) {
      if (user?.role !== UserRole.TENANT_ADMIN && user?.role !== UserRole.SUPER_ADMIN) {
        throw new ForbiddenException("Only a tenant admin can choose who is copied on invoices");
      }
      if (!this.prisma.getTenantId()) {
        throw new ForbiddenException(
          "The invoice CC list is saved per business; no business is selected",
        );
      }
      if (dto.invoiceCcRecipients !== undefined) {
        invoiceCcRecipients = validateCcRecipients(dto.invoiceCcRecipients);
      }
      if (dto.invoiceCcAutomaticSends !== undefined) {
        if (typeof dto.invoiceCcAutomaticSends !== "boolean") {
          throw new BadRequestException("invoiceCcAutomaticSends must be true or false");
        }
        invoiceCcAutomaticSends = dto.invoiceCcAutomaticSends;
      }
    }

    // ownerName, customerEmail, and address fields are stored in TenantConfig
    const tenantId = this.prisma.getTenantId();
    if (tenantId) {
      const configUpdate: Record<string, unknown> = {};
      if (dto.ownerName !== undefined)
        configUpdate.ownerName = typeof dto.ownerName === "string" ? dto.ownerName : "";
      if (dto.customerEmail !== undefined)
        configUpdate.customerEmail = typeof dto.customerEmail === "string" ? dto.customerEmail : "";
      // Address / phone — map frontend field names to TenantConfig column names
      if (dto.street !== undefined)
        configUpdate.addressLine1 = typeof dto.street === "string" ? dto.street : "";
      if (dto.city !== undefined) configUpdate.city = typeof dto.city === "string" ? dto.city : "";
      if (dto.state !== undefined)
        configUpdate.state = typeof dto.state === "string" ? dto.state : "";
      if (dto.zip !== undefined) configUpdate.zip = typeof dto.zip === "string" ? dto.zip : "";
      if (dto.phone !== undefined)
        configUpdate.phone = typeof dto.phone === "string" ? dto.phone : "";
      if (dto.invoiceNotes !== undefined)
        configUpdate.invoiceNotes = typeof dto.invoiceNotes === "string" ? dto.invoiceNotes : "";
      if (dto.invoiceTerms !== undefined)
        configUpdate.invoiceTerms = typeof dto.invoiceTerms === "string" ? dto.invoiceTerms : "";
      // SA-738: a zone change commits WITH these fields and its audit row in one transaction, so a
      // failed save changes no TenantConfig field; without a zone the fields are written as before.
      if (newZone !== undefined)
        await changeTenantTimeZone(this.prisma, {
          tenantId,
          user,
          zone: newZone,
          configUpdate,
          actorKind: "customer",
        });
      if (Object.keys(configUpdate).length > 0) {
        if (newZone === undefined) {
          await this.prisma.tenantConfig.upsert({
            where: { tenantId },
            // SA-1067 Z2: a row-less tenant's first save must not store the column default (New York) as if chosen.
            create: { tenantId, timezone: FALLBACK_ZONE, ...configUpdate },
            update: configUpdate,
          });
        }

        // Anything we just updated shows on the invoice header (address /
        // phone / customer email / business name) or on the body (notes /
        // terms). Cached invoice PDFs would still show the OLD values until
        // the next regeneration — invalidate them so the next download for
        // any invoice picks up the change.
        const invoiceVisibleKeys = [
          "addressLine1",
          "city",
          "state",
          "zip",
          "phone",
          "customerEmail",
          "ownerName",
          "invoiceNotes",
          "invoiceTerms",
        ];
        const touchesInvoice = invoiceVisibleKeys.some((k) => k in configUpdate);
        if (touchesInvoice) {
          await clearTenantInvoicePdfPointers(this.prisma, tenantId); // row 502: no updatedAt bump
        }
      }
    }

    // businessName and email are refused above (B1231); the name saves via PUT /tenants/me/config/branding.
    // taxRate and logoUrl stay in SystemConfig (no dedicated TenantConfig column for them yet). They
    // are written LAST (SA-738): a 403/400 or a failed TenantConfig save leaves them untouched.
    const allowed = ["taxRate", "logoUrl"];
    // R-597 F4: one save at a time (each set is a locked transaction with its audit row; never N at once)
    for (const k of allowed.filter((k) => dto[k] !== undefined))
      await this.svc.set(`settings.${k}`, String(dto[k]), "customer");
    // SA-762r F6: the receipt footer (validated above) follows taxRate/logoUrl.
    if (receiptFooter !== undefined)
      await this.svc.set("settings.receiptFooter", receiptFooter, "customer");
    if (listDefaultPageSize !== undefined)
      await this.svc.set(
        LIST_DEFAULT_PAGE_SIZE_CONFIG_KEY,
        String(listDefaultPageSize),
        "customer",
      );
    if (invoiceStartMode !== undefined)
      await this.svc.set(INVOICE_START_MODE_CONFIG_KEY, invoiceStartMode, "customer");
    // IF-8b: each write carries its own `settings.changed` audit row with before and after (SystemConfigService.set).
    if (invoiceCcRecipients !== undefined)
      await this.svc.set(
        INVOICE_CC_RECIPIENTS_CONFIG_KEY,
        JSON.stringify(invoiceCcRecipients),
        "customer",
      );
    if (invoiceCcAutomaticSends !== undefined)
      await this.svc.set(
        INVOICE_CC_AUTOMATIC_CONFIG_KEY,
        String(invoiceCcAutomaticSends),
        "customer",
      );
    // SA-747: the quick keys are settings JSON too, so they follow the TenantConfig save as well.
    if (quickKeys) await this.quickKeys.save(quickKeys);

    return this.getSettings();
  }

  // ─── Anthropic API Key ───────────────────────────────────────────────────────

  @Get("anthropic")
  @Roles(UserRole.TENANT_ADMIN)
  async getAnthropicSettings(): Promise<{
    configured: boolean;
    keyPreview: string | null;
    source: "business" | "routeflow";
  }> {
    // SA-1102 2.4: this describes the BUSINESS's own key only. RouteFlow's env key is never read here, so it is never
    // previewed to a client; a business with no key of its own runs on RouteFlow's (source "routeflow").
    const stored = await this.svc.get("anthropic.apiKey");
    return {
      configured: !!stored,
      keyPreview: secretPreview(stored),
      source: stored ? "business" : "routeflow",
    };
  }

  @Patch("anthropic")
  @Roles(UserRole.TENANT_ADMIN)
  async updateAnthropicSettings(
    @Body() dto: UpdateAnthropicKeyDto,
    @CurrentUser() user?: JwtPayload,
  ) {
    if (dto.apiKey !== undefined) {
      // "" clears the key (the DTO has already refused anything that is not a Claude key). SA-1102 A-1(d): one audit
      // row per change, with the last 4 characters only.
      await this.svc.set("anthropic.apiKey", dto.apiKey, "customer");
      await auditAiKeyChange(this.prisma, {
        tenantId: this.prisma.getTenantId() ?? null,
        userId: user?.sub ?? null,
        impersonatedBy: user?.impersonatedBy ?? null,
        entityType: "SystemConfig",
        apiKey: dto.apiKey,
      });
    }
    return this.getAnthropicSettings();
  }

  // ─── Email Settings ──────────────────────────────────────────────────────────

  @Get("email")
  @Roles(UserRole.TENANT_ADMIN)
  async getEmailSettings() {
    const all = await this.svc.getAll("email.");
    return {
      fromName: all["email.fromName"] ?? "",
      fromEmail: all["email.fromEmail"] ?? "",
      smtpHost: all["email.smtpHost"] ?? "",
      smtpPort: all["email.smtpPort"] ? parseInt(all["email.smtpPort"]) : 587,
      smtpUser: all["email.smtpUser"] ?? "",
      smtpPassword: all["email.smtpPassword"] ? "••••••••" : "", // mask password in response
      smtpSecure: all["email.smtpSecure"] === "true",
      // Whether THIS tenant's SMTP is fully entered (drives the SMTP field state).
      smtpConfigured: !!(
        all["email.smtpHost"] &&
        all["email.smtpUser"] &&
        all["email.smtpPassword"]
      ),
      // R5: real deliverability — tenant SMTP OR the platform Resend key OR legacy
      // TenantConfig — so the "ready" banner + Test button reflect what the SENDER
      // actually uses (isEmailConfigured), not just SystemConfig SMTP.
      configured: await this.emailService.isEmailConfigured(),
    };
  }

  @Post("email")
  @Roles(UserRole.TENANT_ADMIN)
  async updateEmailSettings(@Body() dto: Record<string, unknown>) {
    const allowed = [
      "fromName",
      "fromEmail",
      "smtpHost",
      "smtpPort",
      "smtpUser",
      "smtpPassword",
      "smtpSecure",
    ];
    // Credential-exfil guard: the stored password belongs to a specific mailbox+server.
    // If the host or user CHANGES without a new password, CLEAR the stored one — never
    // silently replay a saved password against a different server (a hostile/typo'd
    // host would receive the old credential on the next send).
    const newHost = typeof dto.smtpHost === "string" ? dto.smtpHost : undefined;
    const newUser = typeof dto.smtpUser === "string" ? dto.smtpUser : undefined;
    const passwordProvided =
      typeof dto.smtpPassword === "string" &&
      dto.smtpPassword !== "" &&
      dto.smtpPassword !== "••••••••";
    if (!passwordProvided && (newHost !== undefined || newUser !== undefined)) {
      const [curHost, curUser] = await Promise.all([
        this.svc.get("email.smtpHost"),
        this.svc.get("email.smtpUser"),
      ]);
      const mailboxChanged =
        (newHost !== undefined && newHost !== (curHost ?? "")) ||
        (newUser !== undefined && newUser !== (curUser ?? ""));
      if (mailboxChanged) await this.svc.set("email.smtpPassword", "", "customer");
    }
    // R-597 F4: one save at a time; never overwrite with the masked password
    for (const k of allowed.filter((k) => dto[k] !== undefined && dto[k] !== "••••••••"))
      await this.svc.set(`email.${k}`, String(dto[k]), "customer");
    return this.getEmailSettings();
  }

  @Post("email/test")
  @Roles(UserRole.TENANT_ADMIN)
  @HttpCode(HttpStatus.OK)
  async testEmailSettings(@Body() dto: { toEmail: string }) {
    return this.emailService.sendTestEmail(dto.toEmail);
  }

  /**
   * Pre-save SMTP connection check: real handshake + login with the candidate
   * settings (password optional — falls back to the saved one for the same
   * mailbox/server). Returns {ok, message} with actionable, provider-aware guidance;
   * never 500s for a connection problem.
   */
  @Post("email/verify")
  @Roles(UserRole.TENANT_ADMIN)
  @HttpCode(HttpStatus.OK)
  async verifyEmailConnection(
    @Body()
    dto: {
      smtpHost?: string;
      smtpPort?: number;
      smtpUser?: string;
      smtpPassword?: string;
      smtpSecure?: boolean;
    },
  ) {
    return this.emailService.verifySmtpConnection({
      host: dto.smtpHost,
      port: dto.smtpPort,
      secure: dto.smtpSecure,
      user: dto.smtpUser,
      password: dto.smtpPassword,
    });
  }

  // ─── Sending domain (Resend, per-tenant own-domain verification) ──────────────

  @Get("email/domain")
  @Roles(UserRole.TENANT_ADMIN)
  async getSendingDomain() {
    return this.emailService.getSendingDomainStatus();
  }

  @Post("email/domain")
  @Roles(UserRole.TENANT_ADMIN)
  async addSendingDomain(@Body() dto: { domain: string }) {
    return this.emailService.addSendingDomain(dto.domain);
  }

  @Post("email/domain/refresh")
  @Roles(UserRole.TENANT_ADMIN)
  @HttpCode(HttpStatus.OK)
  async refreshSendingDomain() {
    return this.emailService.refreshSendingDomain();
  }

  @Post("email/domain/verify")
  @Roles(UserRole.TENANT_ADMIN)
  @HttpCode(HttpStatus.OK)
  async verifySendingDomain() {
    return this.emailService.verifySendingDomain();
  }

  @Post("email/domain/from")
  @Roles(UserRole.TENANT_ADMIN)
  @HttpCode(HttpStatus.OK)
  async setSendingFrom(@Body() dto: { address: string }) {
    return this.emailService.setSendingFromAddress(dto.address);
  }

  @Delete("email/domain")
  @Roles(UserRole.TENANT_ADMIN)
  async removeSendingDomain() {
    return this.emailService.removeSendingDomain();
  }

  // ─── Clear Financial Data ────────────────────────────────────────────────────

  @Delete("financial-data")
  @Roles(UserRole.TENANT_ADMIN)
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async clearFinancialData(@Body() dto: ClearFinancialDataDto) {
    const tenantId = this.prisma.getTenantId();

    // R2 — nothing below this line is tenant-scoped by the client: the wipe runs on
    // the raw `$transaction` (see the block comment further down), and even
    // `tenantTransaction`/`forTenant` would be no help — both fall through to the
    // UNSCOPED client when there is no tenant (prisma.service.ts
    // `if (!tenantId) return fn(rawTx)`). A destructive bulk wipe has no legitimate
    // all-tenant mode, so this refusal is the guard, not a formality.
    if (!tenantId) {
      throw new ForbiddenException(
        "Clearing financial data requires a tenant context; it cannot be run across tenants.",
      );
    }

    // R4 — typed confirmation: the caller must echo their own tenantId.
    if (dto?.confirmTenantId !== tenantId) {
      throw new BadRequestException(
        "confirmTenantId must match the calling tenant to confirm this irreversible action.",
      );
    }

    // 683 (SA-896): refused while the tenant holds regulated records (checked here, and again inside the tx below).
    await assertNoRegulatedRecords(this.prisma, tenantId);

    // R1 — scope every delete. ⚠️ CHILDREN ARE MATCHED THROUGH THEIR PARENT, NOT BY
    // THEIR OWN tenantId: `tenantId` is `String?` on ALL of these models and
    // nested-created child rows (invoice lines, bill payments written via their
    // parent) carry tenantId = NULL, because they bypass the tenant extension's
    // data.tenantId injection. A `where: { tenantId }` on a child would be SAFE but
    // INCOMPLETE — and here incompleteness is FATAL, not cosmetic:
    // `InvoicePayment.invoiceId` and `BillPayment.vendorBillId` are ON DELETE
    // RESTRICT, so one surviving NULL-tenant payment aborts its parent's delete
    // (P2003) and rolls the entire wipe back.
    //
    // ⚠️ Hence `$transaction`, NOT `tenantTransaction`: the latter hands the callback
    // `_wrapTxWithTenant` (prisma.service.ts), whose SCOPED_METHODS include
    // `deleteMany` and which rewrites EVERY call as
    // `where: { ...args.where, tenantId }`. That injection silently re-scopes the
    // parent filters below back to the child's own tenantId, i.e. exactly the
    // NULL-tenant rows this shape exists to reach. The null-tenant refusal above is
    // what makes running unproxied safe, and every filter here is explicit; the
    // set_config call mirrors what tenantTransaction does so the RLS session
    // variable is not lost along with the proxy.
    //
    // Children are filtered by a RELATION filter on the parent's tenantId rather
    // than by a materialised id list: same scoping, but no unbounded `IN (...)` and
    // no 32767-bind-parameter ceiling on tenants with the most data to clear.
    //
    // ⚠️ KNOWN LIMITATION (pre-existing, deliberately out of scope): `CommissionAccrual`
    // also references Invoice ON DELETE RESTRICT and is NOT cleared here — clearing it
    // would cascade into commission statements/payouts, which this endpoint does not
    // own. A tenant holding commission accruals still fails this wipe on that FK.
    // W-1504 PR-5b (R11): what each delete removed, recorded in one row after the deletes, in the same transaction (a
    // failed insert rolls the wipe back). AuditLog is not a financial table, so the row survives the wipe.
    const actor = requestAuditActor();
    const count = async (p: Promise<{ count: number }>) => (await p).count;
    await this.prisma.$transaction(async (tx) => {
      const deleted: Record<string, number> = {};
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      // 683 (SA-896): the same refusal as the tx's first read, so a regulated record written meanwhile still stops the wipe.
      await assertNoRegulatedRecords(tx, tenantId);

      // SA-1552: refund rows FK the invoices and notes deleted below (RESTRICT), so they go first. Advances are kept.
      deleted.customerRefunds = await deleteTenantRefundsInTx(tx, tenantId);
      deleted.invoicePayments = await count(
        tx.invoicePayment.deleteMany({ where: { invoice: { tenantId } } }),
      );
      deleted.invoiceItems = await count(
        tx.invoiceItem.deleteMany({ where: { invoice: { tenantId } } }),
      );
      // SA-1050 A-1 (WIPE): the write-off events FK the invoice ON DELETE RESTRICT, so they go first, matched through the parent.
      deleted.invoiceWriteOffEvents = await count(
        tx.invoiceWriteOffEvent.deleteMany({ where: { invoice: { tenantId } } }),
      );
      // W-2358: the wipe keeps the customers, so it keeps their contact log: detach it, drop the invoices' follow-up state.
      const collections = await detachTenantCollectionsRows(tx, tenantId);
      deleted.collectionEntriesDetached = collections.entries;
      deleted.invoiceFollowUpStates = collections.followUpStates;
      deleted.invoices = await count(tx.invoice.deleteMany({ where: { tenantId } }));

      // OrderCreditNote.creditNoteId is ON DELETE RESTRICT, so these join rows must
      // go before the credit notes they point at or the delete below aborts.
      deleted.orderCreditNotes = await count(
        tx.orderCreditNote.deleteMany({ where: { creditNote: { tenantId } } }),
      );
      deleted.creditNotes = await count(tx.creditNote.deleteMany({ where: { tenantId } }));

      // W-1483 P2: a posting's FK to its charge allocation is ON DELETE RESTRICT (a posted allocation is never deleted), and the
      // charge delete below cascades to its allocations, so the tenant's postings go first. They carry tenantId directly.
      deleted.purchaseOrderChargePostings = await count(
        tx.purchaseOrderChargePosting.deleteMany({ where: { tenantId } }),
      );
      // SA-1268: PurchaseOrderCharge.vendorBillId is ON DELETE RESTRICT, so charges go before bills.
      deleted.purchaseOrderCharges = await count(
        tx.purchaseOrderCharge.deleteMany({ where: { po: { tenantId } } }),
      );
      deleted.billPayments = await count(
        tx.billPayment.deleteMany({ where: { vendorBill: { tenantId } } }),
      );
      deleted.vendorBillItems = await count(
        tx.vendorBillItem.deleteMany({ where: { vendorBill: { tenantId } } }),
      );
      deleted.vendorBills = await count(tx.vendorBill.deleteMany({ where: { tenantId } }));

      // NOTE: PurchaseOrderItem's relation to PurchaseOrder is named `po` (FK `poId`).
      deleted.purchaseOrderItems = await count(
        tx.purchaseOrderItem.deleteMany({ where: { po: { tenantId } } }),
      );
      deleted.purchaseOrders = await count(tx.purchaseOrder.deleteMany({ where: { tenantId } }));

      // Payment's parent is Transaction, which this endpoint does not touch, so
      // payments are never orphaned by the deletes above; tenantId scoping is right
      // here. NULL-tenant payments are consequently not cleared — a pre-existing
      // limitation of untagged legacy rows, not one introduced by this change.
      deleted.payments = await count(tx.payment.deleteMany({ where: { tenantId } }));

      // SA-750r3 ruling C: the day closes (snapshots of the money deleted above) and the parked counter carts go in the same
      // transaction; both carry tenantId directly, so the scoped where is right. The close's tenant FK is RESTRICT, so a close
      // left behind would also block the tenant's purge.
      deleted.counterDayCloses = await count(
        tx.counterDayClose.deleteMany({ where: { tenantId } }),
      );
      deleted.counterParkedCarts = await count(
        tx.counterParkedCart.deleteMany({ where: { tenantId } }),
      );

      // 683 (#3682 review NIT-3): the reads above are READ COMMITTED, so a regulated sale committed after the first check
      // would go with its invoice. Check again after the deletes, before the commit: any such record rolls the wipe back.
      await assertNoRegulatedRecords(tx, tenantId);

      await writeAuditEvent(tx, {
        tenantId,
        action: "tenant.financial-data-cleared",
        entity: { type: "tenant", id: tenantId },
        actor,
        before: deleted,
        after: null,
        refs: [],
      });
    });

    return { success: true, message: "All financial data cleared successfully" };
  }

  // ─── Route Settings ───────────────────────────────────────────────────────────

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("route")
  async getRouteSettings() {
    const speedRaw = await this.svc.get("route.averageSpeedKmh");
    const serviceRaw = await this.svc.get("route.serviceTimeMinutes");
    const startTimeRaw = await this.svc.get("route.defaultStartTime");
    const depotLatRaw = await this.svc.get("route.defaultDepotLat");
    const depotLngRaw = await this.svc.get("route.defaultDepotLng");

    // Build depot address from TenantConfig
    let depotAddress = "";
    const tenantId = this.prisma.getTenantId();
    if (tenantId) {
      const config = await this.prisma.tenantConfig.findUnique({
        where: { tenantId },
        select: {
          addressLine1: true,
          city: true,
          state: true,
          zip: true,
        },
      });
      if (config) {
        const parts = [
          config.addressLine1,
          config.city,
          [config.state, config.zip].filter(Boolean).join(" "),
        ].filter(Boolean);
        depotAddress = parts.join(", ");
      }
    }

    return {
      averageSpeedKmh: speedRaw != null ? parseFloat(speedRaw) : 50,
      serviceTimeMinutes: serviceRaw != null ? parseFloat(serviceRaw) : 15,
      defaultStartTime: startTimeRaw ?? "08:00",
      depotLat: depotLatRaw != null ? parseFloat(depotLatRaw) : null,
      depotLng: depotLngRaw != null ? parseFloat(depotLngRaw) : null,
      depotAddress,
    };
  }

  @RequirePermission("DISPATCH")
  @Patch("route")
  @UsePipes(new ValidationPipe({ whitelist: true }))
  async updateRouteSettings(@Body() dto: UpdateRouteSettingsDto) {
    if ((dto.depotLat === undefined) !== (dto.depotLng === undefined)) {
      throw new BadRequestException("depotLat and depotLng must be provided together");
    }
    if (dto.averageSpeedKmh !== undefined) {
      await this.svc.set("route.averageSpeedKmh", String(dto.averageSpeedKmh), "customer");
    }
    if (dto.serviceTimeMinutes !== undefined) {
      await this.svc.set("route.serviceTimeMinutes", String(dto.serviceTimeMinutes), "customer");
    }
    if (dto.defaultStartTime !== undefined) {
      await this.svc.set("route.defaultStartTime", dto.defaultStartTime, "customer");
    }
    if (dto.depotLat !== undefined && dto.depotLng !== undefined) {
      await this.svc.set("route.defaultDepotLat", String(dto.depotLat), "customer");
      await this.svc.set("route.defaultDepotLng", String(dto.depotLng), "customer");
    }
    return this.getRouteSettings();
  }

  // ─── Invoice Settings ─────────────────────────────────────────────────────────

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("invoice")
  async getInvoiceSettings() {
    const defaultTerms = await this.svc.get("invoice.defaultTerms");
    const layout = await readInvoiceLayout(this.svc);
    const depositDefaultPercentRaw = await this.svc.get("invoice.depositDefaultPercent");
    const depositCollectAtOrderRaw = await this.svc.get("invoice.depositCollectAtOrder");
    // SA-436 (#2401): lives on TenantConfig (the send tx reads it there); no row reads as OFF.
    const tenantId = this.prisma.getTenantId();
    const cfg = tenantId
      ? await this.prisma.tenantConfig.findUnique({
          where: { tenantId },
          select: { creditAutoApplyOnSend: true },
        })
      : null;
    return {
      defaultTerms: defaultTerms ?? "Net 30",
      hideOriginalPrice: layout.hideOriginalPrice,
      // SA-1031: only the string "true" hides; a tenant that never wrote the key keeps its barcodes.
      hideBarcodes: layout.hideBarcodes,
      // Owner ruling 2026-11-04: only the string "true" hides the Per piece column; a business that never wrote the key keeps it.
      hidePerPiece: layout.hidePerPiece,
      hideSectionSubtotals: layout.hideSectionSubtotals, // W-1485 PR2c: only "true" hides
      showCategorySummary: layout.showCategorySummary, // W-1367 PR-3: absent = off
      showCategorySections: await readLineGroupingSeed(this.svc), // W-1485 PR-4: not a layout switch; absent = off
      // R6a: only the string "true" hides the Amount Paid / Balance Due lines of the invoice PDF and email.
      hideAmountPaid: layout.hideAmountPaid,
      hideBalanceDue: layout.hideBalanceDue,
      // SA-1197 / IF-4a: the account block, absent = ON (the same parse: only the stored "false" turns it off).
      showAccountBalance: layout.showAccountBalance,
      accountBalanceMode: layout.accountBalanceMode, // IF-4b
      accountBalancePlace: layout.accountBalancePlace, // W-3739
      productTotalsPlaces: layout.productTotalsPlaces, // W-2719
      productLines: layout.productLines, // only here: every page loads GET /settings, and this list is long
      hideDueTerms: layout.hideDueTerms, // W-1486
      showPaymentInstructions: layout.showPaymentInstructions,
      footerText: layout.footerText,
      // WP-D1: absent/unset -> null (no tenant deposit default). Row 652: the web clears the field by sending 0, so a
      // stored "0" is also "no tenant default" (every reader treats it as no deposit; the form shows both as blank).
      depositDefaultPercent:
        depositDefaultPercentRaw != null && depositDefaultPercentRaw !== ""
          ? Number(depositDefaultPercentRaw)
          : null,
      depositCollectAtOrder: depositCollectAtOrderRaw === "true",
      creditAutoApplyOnSend: cfg?.creditAutoApplyOnSend ?? false,
    };
  }

  @RequirePermission("FINANCE")
  @Patch("invoice")
  @UsePipes(new ValidationPipe({ whitelist: true }))
  async updateInvoiceSettings(@Body() dto: UpdateInvoiceSettingsDto) {
    if (dto.defaultTerms !== undefined) {
      await this.svc.set("invoice.defaultTerms", dto.defaultTerms, "customer");
    }
    // Every invoice layout switch is a "true"/"false" string under its INVOICE_LAYOUT_KEYS key; one loop, not a copy per switch.
    for (const name of Object.keys(INVOICE_LAYOUT_KEYS) as (keyof typeof INVOICE_LAYOUT_KEYS)[]) {
      const value = dto[name];
      if (value !== undefined)
        await this.svc.set(INVOICE_LAYOUT_KEYS[name], String(value), "customer");
    }
    if (dto.showCategorySections !== undefined) {
      await this.svc.set(LINE_GROUPING_SEED_KEY, String(dto.showCategorySections), "customer");
    }
    if (dto.footerText !== undefined) {
      await this.svc.set(INVOICE_TEXT_KEYS.footerText, dto.footerText.trim(), "customer");
    }
    if (dto.accountBalanceMode !== undefined) {
      await this.svc.set(ACCOUNT_BALANCE_MODE_KEY, dto.accountBalanceMode, "customer"); // IF-4b
    }
    if (dto.accountBalancePlace !== undefined) {
      await this.svc.set(ACCOUNT_BALANCE_PLACE_KEY, dto.accountBalancePlace, "customer"); // W-3739
    }
    if (dto.productTotalsPlaces !== undefined) {
      const places = JSON.stringify([...new Set(dto.productTotalsPlaces)]); // W-2719
      await this.svc.set(PRODUCT_TOTALS_PLACES_KEY, places, "customer");
    }
    const { productTotalsOn: on, productTotalsOff: off } = dto;
    if (on !== undefined || off !== undefined) {
      const change = (before: string | null) => {
        const had = parseProductTotalsPlaces(before);
        const now = PRODUCT_TOTALS_PLACES.filter((p) => p === on || (p !== off && had.includes(p)));
        return JSON.stringify(now); // W-2799
      };
      await this.svc.set(PRODUCT_TOTALS_PLACES_KEY, change, "customer");
    }
    const { productLinesOn: add = [], productLinesOff: drop = [] } = dto;
    if (add.length || drop.length) {
      const change = (before: string | null) => changeProductLines(before, add, drop); // W-2719
      await this.svc.set(PRODUCT_LINES_KEY, change, "customer");
    }
    if (dto.depositDefaultPercent !== undefined) {
      await this.svc.set(
        "invoice.depositDefaultPercent",
        String(dto.depositDefaultPercent),
        "customer",
      );
    }
    if (dto.depositCollectAtOrder !== undefined) {
      await this.svc.set(
        "invoice.depositCollectAtOrder",
        String(dto.depositCollectAtOrder),
        "customer",
      );
    }
    const tenantId = this.prisma.getTenantId();
    if (dto.creditAutoApplyOnSend !== undefined && tenantId) {
      assertTenantWritable(["creditAutoApplyOnSend"], "customer");
      await this.prisma.tenantConfig.upsert({
        where: { tenantId },
        create: {
          tenantId,
          timezone: FALLBACK_ZONE,
          creditAutoApplyOnSend: dto.creditAutoApplyOnSend,
        },
        update: { creditAutoApplyOnSend: dto.creditAutoApplyOnSend },
      });
    }
    return this.getInvoiceSettings();
  }

  // ─── Cost / margin config (pos-cost-roles-spec §1) ────────────────────────────
  // Read: any operator/driver (the sale builder needs the floor). Write: admin
  // only — costing method + margin floors are admin-only settings (spec §4).

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("margin")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  getMarginConfig() {
    return this.svc.getMarginConfig();
  }

  @Patch("margin")
  @Roles(UserRole.TENANT_ADMIN)
  async updateMarginConfig(
    @Body()
    dto: {
      costingMethod?: string;
      defaultMarginFloor?: number;
      categoryFloors?: Record<string, number>;
    },
  ) {
    await this.svc.setMarginConfig(dto);
    return this.svc.getMarginConfig();
  }

  // ─── Sidebar layout (SA-1209) ─────────────────────────────────────────────────
  // Read: with GET /settings (every staff role). Write: admin only, a role check (the roles guard refuses a
  // role mismatch before any permission group). The server checks the shape only; the layout is display only.

  @Patch("nav-layout")
  @Roles(UserRole.TENANT_ADMIN)
  async updateNavLayout(@Body() dto: unknown, @CurrentUser() user?: JwtPayload) {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) {
      throw new ForbiddenException(
        "The sidebar layout is saved per business; no business is selected",
      );
    }
    // W-1499 S1: the one writer (shape check, store, one audit row with before and after; a reset is its own action).
    return writeNavLayout({ svc: this.svc, db: this.prisma }, dto, {
      tenantId,
      userId: user?.sub ?? null,
      impersonatedBy: user?.impersonatedBy ?? null,
    });
  }

  /** IF-7a 7a-2: the layout before the latest save, for "Undo last change". Same TENANT_ADMIN role check as the save. */
  @Get("nav-layout/previous")
  @Roles(UserRole.TENANT_ADMIN)
  async getPreviousNavLayout() {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) {
      throw new ForbiddenException(
        "The sidebar layout is saved per business; no business is selected",
      );
    }
    return readPreviousNavLayout({ svc: this.svc, db: this.prisma }, tenantId);
  }

  // ─── List columns (W-2855) ────────────────────────────────────────────────
  // Read: with GET /settings (every staff role). Write: admin only; `svc.set` writes the audit row. Display only.

  @Patch("list-columns")
  @Roles(UserRole.TENANT_ADMIN)
  @UsePipes(new ValidationPipe({ whitelist: true }))
  async updateListColumns(@Body() dto: UpdateListColumnsDto) {
    await this.svc.set(listColumnsKey(dto.list), JSON.stringify(dto.hidden), "customer");
    return { list: dto.list, hidden: dto.hidden }; // the DTO already holds it to what the reader accepts
  }

  // ─── Remittance / how-to-pay config (P5-14) ────────────────────────────────
  // Read: any operator (buyer-visible seller info, no reason to admin-gate the
  // read). Write: admin only — mirrors margin's read/write split.

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("remittance")
  getRemittanceConfig() {
    return this.svc.getRemittanceConfig();
  }

  @Patch("remittance")
  @Roles(UserRole.TENANT_ADMIN)
  async updateRemittanceConfig(@Body() dto: RemittanceConfigDto) {
    await this.svc.setRemittanceConfig(dto);
    return this.svc.getRemittanceConfig();
  }

  // ─── Pricing tier labels (rung-2 config) ───────────────────────────────────
  // Read: any operator/driver (drivers see priced lines too). Write: admin
  // only — mirrors margin/remittance's read/write split.

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("pricing-tier-labels")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  getPricingTierLabels() {
    return this.svc.getPricingTierLabels();
  }

  @Patch("pricing-tier-labels")
  @Roles(UserRole.TENANT_ADMIN)
  async updatePricingTierLabels(@Body() dto: PricingTierLabelsDto) {
    await this.svc.setPricingTierLabels(dto);
    return this.svc.getPricingTierLabels();
  }
}
