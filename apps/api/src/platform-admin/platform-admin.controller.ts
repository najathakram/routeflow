import {
  Controller,
  Get,
  Patch,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  ConflictException,
  NotFoundException,
  ParseUUIDPipe,
  Optional,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { SuperAdminGuard } from "../tenant/super-admin.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { PlatformAdminService } from "./platform-admin.service";
import { PlatformConfigService } from "./platform-config.service";
import { BillingService } from "../billing/billing.service";
import {
  ADMIN_DISABLE_SOURCE,
  AddonService,
  PROFILE_APPLY_SOURCE,
  type AddonDisableSource,
} from "../billing/addon.service";
import {
  ENDING_SOON_DAYS,
  FeatureOverrideService,
  RECENTLY_ENDED_DAYS,
} from "../billing/feature-override.service";
import { UpdateTenantStatusDto } from "./dto/update-tenant-status.dto";
import { UpdateAiConfigDto } from "./dto/update-ai-config.dto";
import { SetTenantAiCapDto } from "./dto/set-tenant-ai-cap.dto";
import { SetMailWallDto } from "./dto/set-mail-wall.dto";
import { UpdateTenantPlanDto } from "./dto/update-tenant-plan.dto";
import { CreateTenantDto } from "./dto/create-tenant.dto";
import { CreateTenantAdminDto } from "./dto/create-tenant-admin.dto";
import { ResetAdminPasswordDto } from "./dto/reset-admin-password.dto";
import { ResendSignupEmailDto } from "./dto/resend-signup-email.dto";
import { TenantsService } from "../tenants/tenants.service";
import { ExtendTrialDto } from "./dto/extend-trial.dto";
import { ActivateSubscriptionDto } from "./dto/activate-subscription.dto";
import { UpdateTenantConfigDto } from "./dto/update-tenant-config.dto";
import { UpdateTenantPriceDto } from "./dto/update-tenant-price.dto";
import { UpdatePlanPricesDto } from "./dto/update-plan-prices.dto";
import { UpdateTenantClassDto } from "./dto/update-tenant-class.dto";
import { EnableAddonDto, DisableAddonDto, UncompAddonDto } from "../billing/dto/manage-addon.dto";
import { CreateFeatureOverrideDto } from "./dto/manage-feature-override.dto";
import { ApplyFeatureChangesDto, UndoFeatureChangesDto } from "./dto/feature-changes.dto";
import { FeatureChangeService } from "./feature-change.service";
import { SetEntitlementsModeDto } from "./dto/set-entitlements-mode.dto";
import { SetConfigSnapshotFlagDto } from "./dto/set-config-snapshot-flag.dto";
import { ExplainFeatureDiffDto } from "./dto/explain-feature-diff.dto";
import { FEATURE_REGISTRY } from "../billing/feature-registry";
import { toFeatureRegistryRow } from "../billing/feature-registry-row";
import { EntitlementsModeService } from "../billing/entitlements-mode.service";
import { ConfigSnapshotFlagService } from "../billing/config-snapshot-flag.service";
import { FeatureDiffService } from "../billing/feature-diff.service";
import {
  EntitlementSweepService,
  liveDoorRefusal,
  type LiveDoorVerdict,
} from "../billing/entitlement-sweep.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { FeaturePreviewService } from "../billing/feature-preview.service";
import { TenantConfigSnapshotAdminService } from "../billing/tenant-config-snapshot-admin.service";
import { toEffectiveFeature } from "../billing/feature-resolver.service";
import { toFeatureRow } from "../billing/feature-row-model";
import { loadRowCatalogFacts, type RowCatalogFacts } from "../billing/feature-row-routes";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import type {
  AppLinks,
  AppLinksPatch,
  EffectiveFeature,
  FeatureModeState,
  FeaturePreviewRequest,
} from "@routeflow/types";
import { AdminAuditAction } from "./audit-actions.constant";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { BusinessProfileService } from "../billing/business-profile.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import {
  BusinessProfileApplyService,
  type ApplyIo,
} from "../billing/business-profile-apply.service";
import {
  ApplyBusinessProfileDto,
  ConfirmBusinessProfileDto,
} from "./dto/apply-business-profile.dto";
import {
  BusinessCapabilitiesDto,
  ConfirmBusinessCapabilitiesDto,
} from "./dto/business-capabilities.dto";
import type {
  BusinessCapabilitiesApplyResponse,
  BusinessCapabilitiesPreviewResponse,
  BusinessProfileApplyResponse,
  BusinessCapabilities,
  BusinessProfileListResponse,
  BusinessProfilePreviewResponse,
} from "@routeflow/types";
import { PlatformScoped } from "../tenant/platform-scoped.decorator";
import { assertListLimit, parseBucketParam } from "./tenant-bucket-list";

/**
 * Attach a config key's applied mode to its explain-trace row (B1132) and decide the row's Setup fields
 * (W-1954 A1: `served`, `state`, `why`, `actions`) in the one place that does, `toFeatureRow`.
 */
function withConfigMode(
  feature: EffectiveFeature,
  mode?: FeatureModeState,
  facts?: RowCatalogFacts,
): EffectiveFeature {
  return toFeatureRow(mode ? { ...feature, mode } : feature, mode, facts);
}

@ApiTags("platform-admin")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, SuperAdminGuard)
@PlatformScoped()
@Controller("platform-admin")
export class PlatformAdminController {
  constructor(
    private readonly svc: PlatformAdminService,
    private readonly platformConfig: PlatformConfigService,
    private readonly billingService: BillingService,
    private readonly addonService: AddonService,
    private readonly featureOverrides: FeatureOverrideService,
    private readonly entitlementsMode: EntitlementsModeService,
    private readonly configSnapshotFlag: ConfigSnapshotFlagService,
    private readonly featureDiffs: FeatureDiffService,
    private readonly authority: EntitlementAuthority,
    private readonly featurePreview: FeaturePreviewService,
    private readonly snapshotAdmin: TenantConfigSnapshotAdminService,
    private readonly businessProfiles: BusinessProfileService,
    private readonly featureConfig: FeatureConfigService,
    private readonly applyService: BusinessProfileApplyService,
    // FG-1 WP3: the sweep the `live` door reads. Last and optional so a bare stub in a spec compiles; absent = refuse.
    @Optional() private readonly entitlementSweep?: EntitlementSweepService,
    // WP11: the reviewed change-set writer. Last and optional, like the sweep, so the specs that build this
    // controller by position stay valid; the module always provides it.
    @Optional() private readonly featureChanges?: FeatureChangeService,
    // W-1954 A1b: the live and pinned catalogs for a row's `includedIn` and `planGives`. Last and optional, like the two above.
    @Optional() private readonly planCatalog?: PlanCatalogService,
    // W-2918: the sign-up link's own service. Last and optional, like the three above.
    @Optional() private readonly tenants?: TenantsService,
  ) {}

  /**
   * W-1954 A1b: the two catalog reads a Setup page needs, once per page. A read that fails leaves the facts empty
   * (rows then carry [] and null), so the page still loads while the catalog is down.
   */
  private async rowCatalogFacts(
    planKey: string,
    pinnedId: string,
  ): Promise<RowCatalogFacts | undefined> {
    if (!this.planCatalog) return undefined;
    return loadRowCatalogFacts(this.planCatalog, planKey, pinnedId);
  }

  private requireChanges(): FeatureChangeService {
    if (!this.featureChanges) throw new Error("FeatureChangeService is not provided");
    return this.featureChanges;
  }

  @Get("stats")
  @ApiOperation({ summary: "Platform-wide aggregate stats" })
  getStats() {
    return this.svc.getStats();
  }

  @Get("tenants")
  @ApiOperation({ summary: "Paginated, filterable, sortable list of all tenants with stats" })
  @ApiQuery({ name: "page", required: false, type: Number })
  @ApiQuery({ name: "limit", required: false, type: Number })
  @ApiQuery({ name: "search", required: false })
  @ApiQuery({ name: "status", required: false })
  @ApiQuery({ name: "plan", required: false })
  @ApiQuery({
    name: "sortKey",
    required: false,
    enum: ["slug", "name", "status", "plan", "users", "createdAt"],
  })
  @ApiQuery({ name: "sortDir", required: false, enum: ["asc", "desc"] })
  @ApiQuery({ name: "includeDeleted", required: false, type: Boolean })
  @ApiQuery({
    name: "bucket",
    required: false,
    description:
      "Comma list: paying, trial, not_billed, paused, closed, test_demo, internal, unknown",
  })
  @ApiQuery({ name: "attention", required: false, type: Boolean })
  listTenants(
    @Query("page") page = "1",
    @Query("limit") limit = "20",
    @Query("search") search?: string,
    @Query("status") status?: string,
    @Query("plan") plan?: string,
    @Query("sortKey") sortKey?: string,
    @Query("sortDir") sortDir?: string,
    @Query("includeDeleted") includeDeleted?: string,
    @Query("bucket") bucket?: string,
    @Query("attention") attention?: string,
  ) {
    assertListLimit(Number(limit));
    return this.svc.listTenants(Number(page), Number(limit), {
      search: search || null,
      status: status || null,
      plan: plan || null,
      sortKey: sortKey || null,
      sortDir: sortDir === "asc" ? "asc" : sortDir === "desc" ? "desc" : null,
      includeDeleted: includeDeleted === "true" || includeDeleted === "1",
      buckets: parseBucketParam(bucket),
      attention: attention === "true" || attention === "1",
    });
  }

  @Post("tenants")
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: "Manually create a new tenant (admin-provisioned, starts ACTIVE)" })
  createTenant(@Body() dto: CreateTenantDto, @CurrentUser() admin: JwtPayload) {
    return this.svc.createTenant(dto, admin.sub);
  }

  @Get("tenants/:id")
  @ApiOperation({ summary: "Get a single tenant with full details" })
  getTenant(@Param("id") id: string) {
    return this.svc.getTenant(id);
  }

  @Patch("tenants/:id/config")
  @ApiOperation({ summary: "Update tenant configuration (address, phone, etc.)" })
  updateTenantConfig(
    @Param("id") id: string,
    @Body() dto: UpdateTenantConfigDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.svc.updateTenantConfig(id, dto, admin.sub);
  }

  @Get("tenants/:id/ai-cap")
  @ApiOperation({
    summary: "A business's monthly AI allowance on RouteFlow's key (override and default)",
  })
  getTenantAiCap(@Param("id") id: string) {
    return this.platformConfig.getTenantAiCap(id);
  }

  @Patch("tenants/:id/ai-cap")
  @ApiOperation({ summary: "Set, clear (null) or leave a business's monthly AI allowance" })
  async setTenantAiCap(
    @Param("id") id: string,
    @Body() dto: SetTenantAiCapDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    await this.svc.setTenantAiCap(id, dto.aiMonthlyCapUsd, admin.sub);
    return this.platformConfig.getTenantAiCap(id);
  }

  @Get("tenants/:id/mail-wall")
  @ApiOperation({ summary: "A business's allowed mail addresses (enforced for a Test business)" })
  getMailWall(@Param("id") id: string) {
    return this.svc.getMailWall(id);
  }

  @Put("tenants/:id/mail-wall")
  @ApiOperation({ summary: "Replace a business's allowed mail addresses (empty clears the list)" })
  setMailWall(
    @Param("id") id: string,
    @Body() dto: SetMailWallDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.svc.setMailWall(id, dto.addresses, admin.sub);
  }

  @Delete("tenants/:id")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Soft-delete (cancel) a tenant" })
  deleteTenant(@Param("id") id: string, @CurrentUser() admin: JwtPayload) {
    return this.svc.deleteTenant(id, admin.sub);
  }

  @Patch("tenants/:id/status")
  @ApiOperation({ summary: "Suspend or reactivate a tenant" })
  updateStatus(
    @Param("id") id: string,
    @Body() dto: UpdateTenantStatusDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.svc.updateStatus(id, dto, admin.sub);
  }

  @Patch("tenants/:id/plan")
  @ApiOperation({ summary: "Change a tenant's plan" })
  updatePlan(
    @Param("id") id: string,
    @Body() dto: UpdateTenantPlanDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.svc.updatePlan(id, dto, admin.sub);
  }

  @Patch("tenants/:id/class")
  @ApiOperation({ summary: "Change a tenant's classification (production/demo/test/internal)" })
  updateTenantClass(
    @Param("id") id: string,
    @Body() dto: UpdateTenantClassDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.svc.updateTenantClass(id, dto, admin.sub);
  }

  @Post("tenants/:id/impersonate")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Issue a 15-min impersonation token for a tenant (writes are audit-logged).",
  })
  impersonate(@Param("id") id: string, @CurrentUser() admin: JwtPayload) {
    return this.svc.impersonate(id, admin.sub);
  }

  @Post("tenants/:id/extend-trial")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Extend tenant trial period by N days from now" })
  extendTrial(
    @Param("id") id: string,
    @Body() dto: ExtendTrialDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.svc.extendTrial(id, dto.days, admin.sub);
  }

  @Post("tenants/:id/activate-subscription")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Manually activate a tenant subscription via external payment (Zelle, bank transfer, check, etc.)",
  })
  activateManualSubscription(
    @Param("id") id: string,
    @Body() dto: ActivateSubscriptionDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.svc.activateManualSubscription(id, dto, admin.sub);
  }

  @Post("tenants/:id/reset-admin-password")
  @HttpCode(HttpStatus.OK)
  // 5 resets per 15 minutes: each one ends the admin's sessions and mails a link.
  @Throttle({ default: { ttl: 900_000, limit: 5 } })
  @ApiOperation({ summary: "Reset a TENANT_ADMIN password and force change on next login" })
  resetAdminPassword(
    @Param("id") id: string,
    @CurrentUser() admin: JwtPayload,
    @Body() dto: ResetAdminPasswordDto,
  ) {
    return this.svc.resetTenantAdminPassword(id, admin.sub, dto?.userId, dto?.letIn);
  }

  @Post("tenants/:id/resend-signup-email")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 900_000, limit: 5 } })
  @ApiOperation({ summary: "Send a new sign-up link to one waiting admin of this business" })
  async resendSignupEmail(
    @Param("id") id: string,
    @CurrentUser() admin: JwtPayload,
    @Body() dto: ResendSignupEmailDto,
  ) {
    const result = await this.tenants!.resendSignupEmail(id, dto.userId);
    await this.svc.recordAdminAction(id, admin.sub, AdminAuditAction.TENANT_SIGNUP_EMAIL_RESENT, {
      userId: dto.userId,
      ...(result.sent ? { sent: true } : { sent: false, reason: result.reason }),
    });
    return result;
  }

  @Get("tenants/:id/admin")
  @ApiOperation({ summary: "Get the TENANT_ADMIN user info for a tenant (null if none)" })
  getTenantAdmin(@Param("id") id: string) {
    return this.svc.getTenantAdmin(id);
  }

  @Get("tenants/:id/entitlements")
  @ApiOperation({
    summary: "Resolved entitlements (flags/addons/caps/planKey) + live meter usage for a tenant",
  })
  getTenantEntitlements(@Param("id") id: string) {
    return this.svc.getTenantEntitlements(id);
  }

  @Post("tenants/:id/admin")
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: "Create a TENANT_ADMIN account for a tenant that has none" })
  createTenantAdmin(
    @Param("id") id: string,
    @Body() dto: CreateTenantAdminDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.svc.createTenantAdmin(id, dto, admin.sub);
  }

  @Get("stats/growth")
  @ApiOperation({ summary: "Monthly tenant creation counts for charts" })
  @ApiQuery({ name: "months", required: false, type: Number })
  getGrowthStats(@Query("months") months = "12") {
    return this.svc.getGrowthStats(Number(months));
  }

  @Get("billing/overview")
  @ApiOperation({ summary: "Aggregated billing/subscription overview" })
  getBillingOverview() {
    return this.svc.getBillingOverview();
  }

  @Get("audit-logs")
  @ApiOperation({ summary: "Platform-wide audit log with filters" })
  @ApiQuery({ name: "tenantId", required: false })
  @ApiQuery({ name: "action", required: false })
  @ApiQuery({ name: "entityType", required: false })
  @ApiQuery({ name: "userId", required: false })
  @ApiQuery({ name: "from", required: false })
  @ApiQuery({ name: "to", required: false })
  @ApiQuery({ name: "page", required: false, type: Number })
  @ApiQuery({ name: "limit", required: false, type: Number })
  getAuditLogs(
    @Query("tenantId") tenantId?: string,
    @Query("action") action?: string,
    @Query("entityType") entityType?: string,
    @Query("userId") userId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("page") page = "1",
    @Query("limit") limit = "50",
  ) {
    return this.svc.getAuditLogs(
      {
        tenantId: tenantId || null,
        action: action || null,
        entityType: entityType || null,
        userId: userId || null,
        from: from || null,
        to: to || null,
      },
      Number(page),
      Number(limit),
    );
  }

  @Get("audit-logs/facets")
  @ApiOperation({ summary: "Known admin audit action codes + labels for filter dropdowns" })
  getAuditLogFacets() {
    return this.svc.getAuditLogFacets();
  }

  // ─── Billing ──────────────────────────────────────────────────────────────

  @Get("tenants/:id/billing")
  @ApiOperation({ summary: "Get billing info for a tenant (Stripe subscription, plan, etc.)" })
  getTenantBilling(@Param("id") id: string) {
    return this.billingService.getTenantBillingInfo(id);
  }

  @Post("tenants/:id/billing/checkout")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Generate a Stripe Checkout link for a tenant to subscribe",
    description: 'Optional JSON body: { interval?: "month" | "year" } — defaults to month.',
  })
  createCheckout(@Param("id") id: string, @Body("interval") interval?: "month" | "year") {
    return this.billingService.createCheckoutSession(id, {
      interval: interval === "year" ? "year" : "month",
      surface: "ADMIN_LINK",
    });
  }

  @Get("tenants/:id/billing/open-link")
  @ApiOperation({ summary: "The tenant's open payment link (read from Stripe), or null" })
  getOpenLink(@Param("id") id: string) {
    return this.billingService.getOpenLink(id);
  }

  @Post("tenants/:id/billing/open-link/cancel")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Cancel the tenant's open payment link" })
  cancelOpenLink(@Param("id") id: string) {
    return this.billingService.cancelOpenLink(id);
  }

  @Post("tenants/:id/billing/portal")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Generate a Stripe Billing Portal link for a tenant" })
  createPortal(@Param("id") id: string) {
    return this.billingService.createBillingPortalSession(id);
  }

  @Get("tenants/:id/billing/pricing")
  @ApiOperation({
    summary: "Resolved pricing for a tenant (catalog or custom override) + live subscription state",
  })
  getTenantPricing(@Param("id") id: string) {
    return this.svc.getTenantPricing(id);
  }

  @Patch("tenants/:id/billing/price-override")
  @ApiOperation({
    summary: "Set or clear a tenant's custom price override; syncs any live Stripe subscription",
  })
  updateTenantPriceOverride(
    @Param("id") id: string,
    @Body() dto: UpdateTenantPriceDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.svc.updateTenantPriceOverride(id, dto, admin.sub);
  }

  @Get("plans/:planKey/price-impact")
  @ApiOperation({
    summary:
      "R24: how many businesses a plan price edit would re-price, how many keep their own price, and the monthly total (read-only)",
  })
  getPlanPriceImpact(@Param("planKey") planKey: string, @Query("monthly") monthly?: string) {
    return this.svc.getPlanPriceImpact(planKey, monthly);
  }

  @Patch("plans/:planKey/prices")
  @ApiOperation({
    summary:
      "Edit the current catalog price for a plan key; fans out to matching live subscriptions",
  })
  updatePlanPrices(
    @Param("planKey") planKey: string,
    @Body() dto: UpdatePlanPricesDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.svc.updatePlanPrices(planKey, dto, admin.sub);
  }

  // ─── Add-ons ──────────────────────────────────────────────────────────────

  @Get("tenants/:id/addons")
  @ApiOperation({ summary: "List all add-ons for a tenant" })
  listAddons(@Param("id") id: string) {
    return this.addonService.listAddons(id);
  }

  @Post("tenants/:id/addons/enable")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Enable an add-on feature for a tenant" })
  async enableAddon(
    @Param("id") id: string,
    @Body() dto: EnableAddonDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    // SA-693: `comp` is read from the DTO only, never inferred from the absence of a price.
    const comp = dto.comp === true;
    const result = await this.addonService.enableAddon(
      id,
      dto.addonKey,
      dto.stripePriceId,
      dto.acknowledgeUnmetRequires,
      { comp, actorId: admin.sub },
    );
    if (comp) {
      // One audit row per action: a comp is ADDON_COMPED (actor = userId, plus the optional reason).
      await this.svc.recordAdminAction(id, admin.sub, AdminAuditAction.ADDON_COMPED, {
        addonKey: dto.addonKey,
        acknowledgeUnmetRequires: dto.acknowledgeUnmetRequires ?? false,
        ...(dto.reason ? { reason: dto.reason } : {}),
      });
      return result;
    }
    await this.svc.recordAdminAction(id, admin.sub, AdminAuditAction.ADDON_ENABLED, {
      addonKey: dto.addonKey,
      // B524: see the matching note on createFeatureOverride's audit payload.
      acknowledgeUnmetRequires: dto.acknowledgeUnmetRequires ?? false,
    });
    return result;
  }

  @Post("tenants/:id/addons/uncomp")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Turn a comp add-on back into a normal one. Never silently bills: flag-only without a Stripe " +
      "subscription; with one, goes through the billed enable (stripePriceId required)",
  })
  async uncompAddon(
    @Param("id") id: string,
    @Body() dto: UncompAddonDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    const result = await this.addonService.uncompAddon(
      id,
      dto.addonKey,
      dto.stripePriceId,
      admin.sub,
    );
    await this.svc.recordAdminAction(id, admin.sub, AdminAuditAction.ADDON_UNCOMPED, {
      addonKey: dto.addonKey,
      // The mode the service ACTUALLY took (STRIPE / MANUAL / UNBILLED), never inferred from the DTO:
      // a price id can ride along on a call that only flipped the flag.
      billing: result.billing,
      ...(dto.reason ? { reason: dto.reason } : {}),
    });
    return result;
  }

  @Post("tenants/:id/addons/disable")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Disable an add-on feature for a tenant" })
  async disableAddon(
    @Param("id") id: string,
    @Body() dto: DisableAddonDto,
    @CurrentUser() admin: JwtPayload,
    /** SA-788 A3: who is asking decides the record's source; this route is the direct admin disable. */
    source: AddonDisableSource = ADMIN_DISABLE_SOURCE,
  ) {
    const result = await this.addonService.disableAddon(id, dto.addonKey, admin.sub, source);
    await this.svc.recordAdminAction(id, admin.sub, AdminAuditAction.ADDON_DISABLED, {
      addonKey: dto.addonKey,
    });
    return result;
  }

  // ─── Feature overrides ────────────────────────────────────────────────────

  @Get("features/registry")
  @ApiOperation({ summary: "The full feature registry — FeatureRegistryRow[] (design contract)" })
  listFeatureRegistry() {
    return FEATURE_REGISTRY.map(toFeatureRegistryRow);
  }

  // ─── Feature grants v2 brief A (design 2026-09-17 §2): shadow/live switch + diff log ───────

  @Get("entitlements/mode")
  @ApiOperation({ summary: "The global shadow/live entitlements-resolver switch" })
  async getEntitlementsMode() {
    return { mode: await this.entitlementsMode.getMode() };
  }

  @Put("entitlements/mode")
  @ApiOperation({
    summary:
      "Switch shadow/live. live refuses (409) unless the entitlement sweep finds 0 courtesy gaps and 0 unexplained, and refuses if the sweep does not finish in 30 seconds.",
  })
  async setEntitlementsMode(@Body() dto: SetEntitlementsModeDto, @CurrentUser() admin: JwtPayload) {
    if (dto.mode === "live") {
      // FG-1 WP3: one door, fed by the sweep (the same function as the report). No override: a refusal is final.
      const verdict: LiveDoorVerdict = this.entitlementSweep
        ? await this.entitlementSweep.liveDoor()
        : { clear: false, reason: "error", courtesyGaps: 0, unexplained: 0, tenants: 0 };
      if (!verdict.clear) {
        throw new ConflictException({
          statusCode: 409,
          code: API_ERROR_CODES.UNEXPLAINED_DIFFS,
          message: liveDoorRefusal(verdict),
        });
      }
    }
    await this.entitlementsMode.setMode(dto.mode);
    await this.svc.recordAdminAction(null, admin.sub, AdminAuditAction.ENTITLEMENTS_MODE_CHANGED, {
      mode: dto.mode,
      reason: dto.reason ?? null,
    });
    return { mode: dto.mode };
  }

  // ─── Config snapshot flag (Lane B A2c) ────────────────────────────────────
  // One of the four production flags an agent never flips — read-only for anyone but the owner,
  // who calls PUT directly. GET never mutates. Every PUT is audited with the actor and reason,
  // regardless of the resulting value.

  @Get("entitlements/config-snapshot")
  @ApiOperation({
    summary:
      "Whether automatic config snapshot/restore on plan changes is switched on (default OFF)",
  })
  async getConfigSnapshotFlag() {
    return { enabled: await this.configSnapshotFlag.isEnabled() };
  }

  @Put("entitlements/config-snapshot")
  @ApiOperation({
    summary:
      "Switch automatic config snapshot/restore on plan changes on/off — live, no redeploy, effective across replicas within ~5 s. Audited with the reason and the actor.",
  })
  async setConfigSnapshotFlag(
    @Body() dto: SetConfigSnapshotFlagDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    // The cache can be up to ~5 s stale — force a real database read before recording the
    // flip, so the audit row's `previous` is the flag's actual last-committed value, not a
    // possibly-stale cached one from before another replica's write.
    this.configSnapshotFlag.invalidate();
    const previous = await this.configSnapshotFlag.isEnabled();
    await this.configSnapshotFlag.setEnabled(dto.enabled);
    await this.svc.recordAdminAction(
      null,
      admin.sub,
      AdminAuditAction.CONFIG_SNAPSHOT_FLAG_CHANGED,
      { previous, enabled: dto.enabled, reason: dto.reason },
    );
    return { enabled: dto.enabled };
  }

  @Get("features/diffs")
  @ApiOperation({ summary: "Shadow-mode disagreements between the old path and the resolver" })
  @ApiQuery({ name: "tenantId", required: false })
  @ApiQuery({ name: "unexplainedOnly", required: false, type: Boolean })
  listFeatureDiffs(
    @Query("tenantId") tenantId?: string,
    @Query("unexplainedOnly") unexplainedOnly?: string,
  ) {
    return this.featureDiffs.list({
      tenantId: tenantId || undefined,
      unexplainedOnly: unexplainedOnly === "true" || unexplainedOnly === "1",
    });
  }

  @Post("features/diffs/:id/explain")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Record why a diff row is expected, unblocking the live switch" })
  async explainFeatureDiff(
    @Param("id") id: string,
    @Body() dto: ExplainFeatureDiffDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    const result = await this.featureDiffs.explain(id, dto.explanation);
    await this.svc.recordAdminAction(null, admin.sub, AdminAuditAction.FEATURE_DIFF_EXPLAINED, {
      diffId: id,
    });
    return result;
  }

  @Get("tenants/:id/features/effective")
  @ApiOperation({ summary: "Every registry key's resolved verdict for one tenant (explain trace)" })
  async getTenantFeaturesEffective(@Param("id") id: string) {
    // W-1954 A1: an admin read never serves this replica's 30 s caches (the row model must show what was just saved).
    this.authority.invalidate(id);
    this.featureConfig.forgetCachedModes(id);
    const [resolved, oldPathByKey, mode] = await Promise.all([
      this.authority.resolveAll(id),
      this.authority.computeOldPathAll(id),
      this.entitlementsMode.getMode(),
    ]);
    if (!resolved) {
      return { effective: [], computedAt: new Date().toISOString(), unavailable: true };
    }
    const modes = await this.configModesByKey(id);
    const [facts, recentlyEnded] = await Promise.all([
      this.rowCatalogFacts(resolved.planKey, resolved.catalogVersionId),
      this.featureOverrides.recentlyEnded(id, new Date()),
    ]);
    return {
      // WP11: the hash a save sends back as `expected` (compare-and-set against a concurrent change).
      inputsHash: this.featureChanges ? await this.featureChanges.inputsHash(id) : undefined,
      recentlyEnded,
      windows: { recentlyEndedDays: RECENTLY_ENDED_DAYS, endingSoonDays: ENDING_SOON_DAYS },
      effective: FEATURE_REGISTRY.map((f) => {
        const entry = resolved.byKey.get(f.key)!;
        // Opus review of 9923b87c, item 5: `serving` is the OLD PATH's verdict (what's
        // actually applied while entitlements.mode is "shadow"), not the resolver's own
        // value — those two only coincide by construction, and the whole point of the
        // explain trace is to show where they diverge. `enforced` reflects the REAL mode:
        // true only once "live" makes the resolver's verdict the one that's applied.
        const serving = oldPathByKey.get(f.key) ?? entry.effective;
        return withConfigMode(
          toEffectiveFeature(
            entry,
            serving,
            resolved.planKey,
            resolved.catalogVersionId,
            mode === "live",
          ),
          modes.get(f.key),
          facts,
        );
      }),
      computedAt: resolved.computedAt,
    };
  }

  @Get("tenants/:id/features/effective/:key")
  @ApiOperation({ summary: "One registry key's resolved verdict for one tenant (explain trace)" })
  async getTenantFeatureEffective(@Param("id") id: string, @Param("key") key: string) {
    this.authority.invalidate(id);
    this.featureConfig.forgetCachedModes(id);
    const [resolved, oldPathByKey, mode] = await Promise.all([
      this.authority.resolveAll(id),
      this.authority.computeOldPathAll(id),
      this.entitlementsMode.getMode(),
    ]);
    if (!resolved) return { key, unavailable: true };
    const entry = resolved.byKey.get(key);
    if (!entry) throw new NotFoundException(`"${key}" is not a registered feature key.`);
    const serving = oldPathByKey.get(key) ?? entry.effective;
    const modes = await this.configModesByKey(id, key);
    const facts = await this.rowCatalogFacts(resolved.planKey, resolved.catalogVersionId);
    return withConfigMode(
      toEffectiveFeature(
        entry,
        serving,
        resolved.planKey,
        resolved.catalogVersionId,
        mode === "live",
      ),
      modes.get(key),
      facts,
    );
  }

  /**
   * B1132: the tenant's applied mode for every config-bearing registry key (or just `only`), from
   * `FeatureConfigService.getState`, the SAME read behind `GET .../feature-config/:key` that the
   * Setup tab's "Current setup" card shows, so the console row can never disagree with it. A failed
   * read leaves that key without a `mode` (the console falls back to its plain row) rather than
   * failing the whole explain trace.
   */
  private async configModesByKey(
    tenantId: string,
    only?: string,
  ): Promise<Map<string, FeatureModeState>> {
    const keys = FEATURE_REGISTRY.filter((f) => f.config && (only === undefined || f.key === only));
    const states = await Promise.all(
      keys.map(async (f) => {
        try {
          return [f.key, await this.featureConfig.getState(tenantId, f.key)] as const;
        } catch {
          return null;
        }
      }),
    );
    return new Map(states.filter((e): e is NonNullable<typeof e> => e !== null));
  }

  @Post("tenants/:id/features/preview")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Before/after per key for a hypothetical plan/override/mode change — writes nothing",
  })
  previewTenantFeatures(@Param("id") id: string, @Body() body: FeaturePreviewRequest) {
    return this.featurePreview.preview(id, body ?? {});
  }

  @Post("tenants/:id/features/changes")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Save one reviewed set of feature changes (grant, deny, clear) in one transaction. expected is the inputsHash the page read; a different current hash refuses the whole set (409). dryRun checks it and writes nothing.",
  })
  async applyFeatureChanges(
    @Param("id") id: string,
    @Body() dto: ApplyFeatureChangesDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    if (dto.dryRun) return this.requireChanges().preview(id, dto);
    return this.requireChanges().apply(id, admin.sub, dto);
  }

  @Post("tenants/:id/features/changes/:auditId/undo")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Undo one saved set, once, if nothing has changed since it was saved (409 otherwise)",
  })
  async undoFeatureChanges(
    @Param("id") id: string,
    @Param("auditId") auditId: string,
    @Body() dto: UndoFeatureChangesDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.requireChanges().undo(id, admin.sub, auditId, dto.reason);
  }

  @Get("tenants/:id/feature-overrides")
  @ApiOperation({ summary: "List all feature overrides for a tenant (including revoked/expired)" })
  listFeatureOverrides(@Param("id") id: string) {
    return this.featureOverrides.list(id);
  }

  @Post("tenants/:id/feature-overrides")
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: "Grant or deny a tenant a specific feature key, overriding its plan/addon state",
  })
  async createFeatureOverride(
    @Param("id") id: string,
    @Body() dto: CreateFeatureOverrideDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    // B524: enforces the registry key's `requires` (allOf/anyOf) for a GRANT — DENY is never
    // checked (denying something has no prerequisite to satisfy). The actual check is
    // `EntitlementAuthority.assertFeatureRequiresMet`, shared with `AddonService.enableAddon`'s
    // identical guard — see that method's own doc for why it isn't inside
    // `FeatureOverrideService.create` itself (a real DI cycle) and why calling it from here
    // instead is safe only as long as this controller stays the ONE caller of `.create()` —
    // `feature-override-single-caller.spec.ts` (billing/) is the static guard for that.
    if (dto.effect === "GRANT") {
      await this.authority.assertFeatureRequiresMet(
        id,
        dto.featureKey,
        dto.acknowledgeUnmetRequires,
      );
    }
    const result = await this.featureOverrides.create({
      tenantId: id,
      featureKey: dto.featureKey,
      effect: dto.effect,
      kind: dto.kind,
      reason: dto.reason,
      expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
      createdById: admin.sub,
    });
    // B524 fix round (Opus review finding F1): `FeatureOverrideService.create` only
    // invalidates its OWN 30s override cache (`allActive()`), never the resolver's separate
    // 30s cache layered on top — so a GRANT here that unblocks a `requires` check on a
    // SUBSEQUENT call (e.g. enabling `driver_payments` right after granting its prerequisite)
    // could read the pre-grant snapshot and 400 for up to 30s. Mirrors the B509 fix
    // `AddonService.enableAddon`/`disableAddon` already apply to themselves.
    this.authority.invalidate(id);
    await this.svc.recordAdminAction(id, admin.sub, AdminAuditAction.FEATURE_OVERRIDE_SET, {
      featureKey: dto.featureKey,
      effect: dto.effect,
      // result.kind (not dto.kind): the row's actual persisted value, so an omitted `kind`
      // still audits the true default (COMP) rather than `undefined`.
      kind: result.kind,
      reason: dto.reason,
      expiresAt: dto.expiresAt ?? null,
      // B524: the audit trail must show whether this write is one B524 would otherwise have
      // blocked — "who granted an inconsistent entitlement and did they knowingly override
      // the check" is exactly the question this field answers.
      acknowledgeUnmetRequires: dto.acknowledgeUnmetRequires ?? false,
    });
    return result;
  }

  @Post("tenants/:id/feature-overrides/:overrideId/revoke")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Revoke a tenant feature override (immediate — history is kept)" })
  async revokeFeatureOverride(
    @Param("id") id: string,
    @Param("overrideId") overrideId: string,
    @CurrentUser() admin: JwtPayload,
  ) {
    const result = await this.featureOverrides.revoke(id, overrideId);
    // B524 fix round (F1) — same resolver-cache staleness as createFeatureOverride above,
    // in the other direction: a revoke that removes a `requires` prerequisite must be visible
    // to the NEXT grant attempt immediately, not up to 30s later.
    this.authority.invalidate(id);
    await this.svc.recordAdminAction(id, admin.sub, AdminAuditAction.FEATURE_OVERRIDE_REVOKED, {
      overrideId,
    });
    return result;
  }

  // ─── Business profiles ─────────────────────────────────────────────────────
  // Every route here inherits the class-level SuperAdminGuard: tenant roles are refused.

  @Get("business-profiles")
  @ApiOperation({ summary: "The business profiles a platform admin can apply to a tenant" })
  listBusinessProfiles(): BusinessProfileListResponse {
    return this.businessProfiles.list();
  }

  @Get("tenants/:id/business-capabilities")
  @ApiOperation({
    summary: "The capability ticks (delivery, shipping, counter, door payments) for one tenant",
  })
  getBusinessCapabilities(@Param("id") id: string): Promise<BusinessCapabilities> {
    return this.businessProfiles.capabilities(id);
  }

  @Post("tenants/:id/business-profile/preview")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "What applying a business profile would change for this tenant — writes nothing",
  })
  previewBusinessProfile(
    @Param("id") id: string,
    @Body() dto: ApplyBusinessProfileDto,
  ): Promise<BusinessProfilePreviewResponse> {
    return this.businessProfiles.preview(id, dto.profile);
  }

  /**
   * Confirm. The plan is recomputed HERE from the tenant's current state (never trusted from the
   * client) and validated whole before the first write. Writes go through the existing audited
   * paths only — this controller's own add-on disable, the add-on comp enable (SA-769: a profile's
   * add-on grants are comp rows, never GRANT overrides) and override create/revoke, and
   * `FeatureConfigService.set` — in the order billing disables → grants → modes → denies. The
   * disables (paid modules, owner ruling) come first so a billing failure refuses the apply before
   * anything else is written; only fleet-OFF profiles have any, and their modes need no fleet.
   * Grants precede modes and modes precede denies because `set()` checks the fleet rule against
   * the SAVED state: delivery needs the fleet granted first, and a fleet is denied only after the
   * mode has moved off delivery. BO-04: this route is a thin alias - the preset goes through its ticks onto
   * the same plan and the same `applyResolvedLocked` as `business-capabilities`. Re-applying is idempotent (every step becomes a skip). Not one DB
   * transaction: a mid-way failure leaves the steps already written, each audited, and a re-apply
   * completes the rest.
   */
  @Post("tenants/:id/business-profile")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Apply a business profile to a tenant (audited; idempotent)" })
  applyBusinessProfile(
    @Param("id") id: string,
    @Body() dto: ConfirmBusinessProfileDto,
    @CurrentUser() admin: JwtPayload,
  ): Promise<BusinessProfileApplyResponse> {
    // Plan-then-apply under the add-on locks the enable path takes (#3199 review): see withConfirmLock.
    return this.businessProfiles.withConfirmLock(id, async () => {
      // BO-04 review: re-plan from the DB, not this replica's 30s mode cache (see forgetCachedModes).
      this.featureConfig.forgetCachedModes(id);
      // W-1954 A1: optional compare-and-set; absent = unchanged.
      if (dto.expected != null) await this.requireChanges().assertFresh(id, dto.expected);
      const resolved = await this.businessProfiles.plan(id, dto.profile);
      const done = await this.applyService.applyResolvedLocked(
        id,
        resolved,
        dto,
        { id: admin.sub, kind: "PLATFORM_ADMIN", source: PROFILE_APPLY_SOURCE },
        this.applyIo(id, admin),
      );
      return { profile: resolved.profile.key as BusinessProfileApplyResponse["profile"], ...done };
    });
  }

  @Post("tenants/:id/business-capabilities/preview")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "What ticking these capabilities would change for this tenant (and whether it is blocked) - writes nothing",
  })
  previewBusinessCapabilities(
    @Param("id") id: string,
    @Body() dto: BusinessCapabilitiesDto,
  ): Promise<BusinessCapabilitiesPreviewResponse> {
    return this.businessProfiles.previewCapabilities(id, dto);
  }

  /**
   * BO-04: confirm for capability ticks. The ticks map to the ONE planner the presets use, then the SAME
   * apply sequence runs (`applyResolvedLocked`): nothing here has its own plan or its own write order.
   */
  @Post("tenants/:id/business-capabilities")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Apply capability ticks to a tenant (audited; idempotent)" })
  applyBusinessCapabilities(
    @Param("id") id: string,
    @Body() dto: ConfirmBusinessCapabilitiesDto,
    @CurrentUser() admin: JwtPayload,
  ): Promise<BusinessCapabilitiesApplyResponse> {
    return this.businessProfiles.withConfirmLock(id, async () => {
      // BO-04 review: re-plan from the DB, not this replica's 30s mode cache (see forgetCachedModes).
      this.featureConfig.forgetCachedModes(id);
      // W-1954 A1: optional compare-and-set; absent = unchanged.
      if (dto.expected != null) await this.requireChanges().assertFresh(id, dto.expected);
      const resolved = await this.businessProfiles.planCapabilities(id, dto);
      const done = await this.applyService.applyResolvedLocked(
        id,
        resolved,
        dto,
        { id: admin.sub, kind: "PLATFORM_ADMIN", source: PROFILE_APPLY_SOURCE },
        this.applyIo(id, admin),
      );
      return { capabilities: resolved.capabilities, preset: resolved.preset, ...done };
    });
  }

  /** The three admin writes and the audit the shared apply sequence calls back into (the routes above, audited). */
  private applyIo(id: string, admin: JwtPayload): ApplyIo {
    return {
      disableAddon: (addonKey) => this.disableAddon(id, { addonKey }, admin, PROFILE_APPLY_SOURCE),
      createOverride: (input) => this.createFeatureOverride(id, input, admin),
      revokeOverride: (overrideId) => this.revokeFeatureOverride(id, overrideId, admin),
      audit: (action, details) =>
        this.svc.recordAdminAction(id, admin.sub, AdminAuditAction[action], details),
    };
  }

  // ─── Configuration snapshots (Lane B A2 step c) ───────────────────────────
  // Every route here inherits the class-level SuperAdminGuard.

  @Get("tenants/:id/config-snapshots")
  @ApiOperation({
    summary: "A tenant's archived feature-config snapshots (taken on downgrade), newest first",
  })
  listConfigSnapshots(@Param("id", ParseUUIDPipe) id: string) {
    return this.snapshotAdmin.list(id);
  }

  @Get("tenants/:id/config-snapshots/:snapshotId/preview")
  @ApiOperation({
    summary: "What restoring this snapshot would restore / keep / skip right now — writes nothing",
  })
  previewConfigSnapshotRestore(
    @Param("id", ParseUUIDPipe) id: string,
    @Param("snapshotId", ParseUUIDPipe) snapshotId: string,
  ) {
    return this.snapshotAdmin.preview(id, snapshotId);
  }

  @Post("tenants/:id/config-snapshots/:snapshotId/restore")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Restore Now — apply one snapshot as-was to the tenant's current plan" })
  async restoreConfigSnapshot(
    @Param("id", ParseUUIDPipe) id: string,
    @Param("snapshotId", ParseUUIDPipe) snapshotId: string,
    @CurrentUser() admin: JwtPayload,
  ) {
    // The audit row (with the report) is written by the service INSIDE the restore transaction.
    return this.snapshotAdmin.restoreNow(id, snapshotId, admin.sub);
  }

  // ─── Mobile app install links ─────────────────────────────────────────────

  @Get("app-links")
  @ApiOperation({ summary: "Get the global mobile app install links (Get the app page)" })
  getAppLinks(): Promise<AppLinks> {
    return this.platformConfig.getAppLinks();
  }

  @Put("app-links")
  @ApiOperation({
    summary: "Set the mobile app install links (string sets, empty or null clears, absent leaves)",
  })
  async updateAppLinks(
    @Body() dto: AppLinksPatch,
    @CurrentUser() admin: JwtPayload,
  ): Promise<AppLinks> {
    const previous = await this.platformConfig.getAppLinks();
    const next = await this.platformConfig.setAppLinks(dto);
    await this.svc.recordAdminAction(null, admin.sub, AdminAuditAction.APP_LINKS_UPDATED, {
      previous,
      next,
    });
    return next;
  }

  // ─── Platform AI Configuration ────────────────────────────────────────────

  @Get("ai-config")
  @ApiOperation({ summary: "Get platform-wide Claude AI configuration" })
  getAiConfig() {
    return this.platformConfig.getAiConfig();
  }

  @Patch("ai-config")
  @ApiOperation({ summary: "Update platform-wide Claude AI configuration" })
  updateAiConfig(@Body() dto: UpdateAiConfigDto, @CurrentUser() admin: JwtPayload) {
    return this.platformConfig.updateAiConfig(dto, admin.sub);
  }

  @Get("ai-config/usage")
  @ApiOperation({
    summary: "Platform-wide Claude usage rollup (OCR/forecast scans, tokens, spend)",
  })
  @ApiQuery({ name: "days", required: false, type: Number })
  getAiUsage(@Query("days") days = "30") {
    return this.platformConfig.getAiUsage(Number(days));
  }

  @Post("ai-config/test")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Verify the stored Anthropic key against the API (stores verifiedAt)" })
  testAiConnection() {
    return this.platformConfig.testConnection();
  }
}
