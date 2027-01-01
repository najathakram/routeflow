import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { normalizeReceiptKey } from "./po-receipt-writer";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { AddonGuard } from "../billing/addon.guard";
import { RequireAddon } from "../billing/require-addon.decorator";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { RequirePlanFlag } from "../billing/require-plan-flag.decorator";
import { InventoryService } from "./inventory.service";
import {
  CostRead,
  costNeededForDocument,
  redactCount,
  redactCountLine,
  redactCountsPage,
  redactMovement,
  redactMovementsPage,
  redactPoCharge,
  redactProductRow,
  redactPurchaseOrder,
  redactPurchaseOrderPage,
  redactVariantAssign,
} from "../common/cost-fields";
import { InventoryMovementsExportService } from "./inventory-movements-export.service";
import { streamCsv } from "../products/products-export.stream";
import { ExportMovementsDto } from "./dto/export-movements.dto";
import { RecordPurchaseDto } from "./dto/record-purchase.dto";
import {
  CreatePoChargeDto,
  CreatePurchaseOrderDto,
  ReceivePurchaseOrderDto,
} from "./dto/create-purchase-order.dto";
import { normalizeChargeKey } from "./po-charge-replay";
import { RecordAdjustmentDto } from "./dto/record-adjustment.dto";
import { ProductCountDto } from "./dto/product-count.dto";
import { CommitStockCountDto } from "./dto/commit-stock-count.dto";
import { ListMovementsDto } from "./dto/list-movements.dto";
import { ListPurchaseOrdersDto } from "./dto/list-purchase-orders.dto";
import { StockPositionQueryDto } from "./dto/stock-position-query.dto";
import { UpdatePurchaseOrderDto } from "./dto/update-purchase-order.dto";
import { SendPurchaseOrderDto } from "./dto/send-purchase-order.dto";
import { PurchaseOrderPdfService } from "./purchase-order-pdf.service";
import { PurchaseOrderSendEmailService } from "./purchase-order-send-email";
import { CreateSupplierDto } from "./dto/create-supplier.dto";
import { UpdateSupplierDto } from "./dto/update-supplier.dto";
import { SetCostBasisDto } from "./dto/set-cost-basis.dto";
import { BulkSetCostBasisDto } from "./dto/bulk-set-cost-basis.dto";
import { RecomputeCostsDto } from "./dto/recompute-costs.dto";
import {
  CommitStockCountSessionDto,
  ListStockCountSessionsDto,
  StartStockCountDto,
  UpsertStockCountLineDto,
} from "./dto/stock-count-session.dto";
import { VariantAssignDto } from "./dto/variant-assign.dto";
import { ReorderSettingsDto } from "./dto/reorder-settings.dto";

import { RequirePermission, PermissionBase } from "../auth/permissions/permission.decorators";
@RequirePermission("CATALOG")
@Controller("inventory")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class InventoryController {
  constructor(
    private readonly inventoryService: InventoryService,
    private readonly movementsExporter: InventoryMovementsExportService,
    private readonly poPdf: PurchaseOrderPdfService,
    private readonly poSendEmail: PurchaseOrderSendEmailService,
  ) {}

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("overview")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  // Every role above reads the stock rows; the service fills the cost figures only for a cost viewer.
  getStockOverview(@CurrentUser() user: JwtPayload) {
    return this.inventoryService.getStockOverview(user);
  }

  /** W-1478: stock position for the PO screens (declared before any `:id` route). */
  @Get("stock-position")
  stockPosition(@Query() q: StockPositionQueryDto, @CurrentUser() user: JwtPayload) {
    return this.inventoryService.getStockPositions(
      q.productIds,
      { excludePoId: q.excludePoId },
      user,
    );
  }

  @Get("movements")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  async listMovements(@Query() query: ListMovementsDto, @CurrentUser() user: JwtPayload) {
    const costVisible = await this.inventoryService.costVisibleFor(user);
    return redactMovementsPage(await this.inventoryService.listMovements(query), costVisible);
  }

  // The movements list's own filters as a streamed CSV (never paged, capped, audit-logged). OPERATOR
  // only: the class-level gate applies (the list above admits DRIVER; this export must not). Declared
  // before any `movements/:id` route. A refused window is a JSON 400 before the first byte.
  @Get("movements/export.csv")
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async exportMovementsCsv(
    @Query() query: ExportMovementsDto,
    @CurrentUser() user: { sub?: string; id?: string },
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const { csv, filename } = await this.movementsExporter.prepare(query, {
      userId: user?.sub ?? user?.id ?? null,
      ip: req?.ip ?? null,
      costVisible: await this.inventoryService.costVisibleFor(user as JwtPayload),
    });
    await streamCsv(res, filename, csv);
  }

  // B168: writes inherit the class-level OPERATOR gate; DRIVER reads below are deliberate.
  @Post("movements/purchase")
  async recordPurchase(
    @Body() dto: RecordPurchaseDto,
    @CurrentUser() user: JwtPayload & { id: string },
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    const movement = await this.inventoryService.recordPurchase(dto, user.id, idempotencyKey);
    return redactMovement(movement, await this.inventoryService.costVisibleFor(user));
  }

  @Post("movements/adjustment")
  async recordAdjustment(
    @Body() dto: RecordAdjustmentDto,
    @CurrentUser() user: JwtPayload & { id: string },
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    // B1415 M1b: a retried adjustment with the same key applies once (see adjustment-idempotency.ts).
    const movement = await this.inventoryService.recordAdjustment(dto, user.id, idempotencyKey);
    return redactMovement(movement, await this.inventoryService.costVisibleFor(user));
  }

  // SA-828 (row 657): set a product's stock to a count, or adjust it, in one of its units.
  @Post("products/:id/count")
  @Roles(UserRole.OPERATOR)
  countProduct(
    @Param("id") id: string,
    @Body() dto: ProductCountDto,
    @CurrentUser() user: { id: string },
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.inventoryService.countProduct(id, dto, user.id, idempotencyKey);
  }

  @Post("stock-count/commit")
  @Roles(UserRole.OPERATOR)
  commitStockCount(@Body() dto: CommitStockCountDto, @CurrentUser() user: { id: string }) {
    return this.inventoryService.commitStockCount(dto, user.id);
  }

  // ── Variant assignment (PR-D): generic → variants, one transaction ──
  @CostRead(redactVariantAssign)
  @Post("variant-assign")
  @Roles(UserRole.OPERATOR)
  assignToVariants(@Body() dto: VariantAssignDto, @CurrentUser() user: { id: string }) {
    return this.inventoryService.assignToVariants(dto, user.id);
  }

  // ── Durable stock-count sessions (PR-C) ──
  // The one-shot `stock-count/commit` above is unchanged; these add the
  // paused/resumable server-side session so a count survives a device change.

  @Post("stock-counts")
  startStockCountSession(@Body() dto: StartStockCountDto, @CurrentUser() user: { sub: string }) {
    return this.inventoryService.startStockCountSession(dto, user);
  }

  @CostRead(redactCountsPage)
  @Get("stock-counts")
  listStockCountSessions(@Query() query: ListStockCountSessionsDto) {
    return this.inventoryService.listStockCountSessions(query);
  }

  @CostRead(redactCount)
  @Get("stock-counts/:id")
  getStockCountSession(@Param("id") id: string) {
    return this.inventoryService.getStockCountSession(id);
  }

  /** Row 562 S1: a few hundred bytes, polled while a long seed or commit runs. A pure read. */
  @Get("stock-counts/:id/progress")
  getStockCountProgress(@Param("id") id: string) {
    return this.inventoryService.getStockCountProgress(id);
  }

  /** Autosave one counted line. Idempotent per (session, product). */
  @CostRead(redactCountLine)
  @Put("stock-counts/:id/lines")
  upsertStockCountLine(
    @Param("id") id: string,
    @Body() dto: UpsertStockCountLineDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.inventoryService.upsertStockCountLine(id, dto, user);
  }

  @Delete("stock-counts/:id/lines/:productId")
  removeStockCountLine(@Param("id") id: string, @Param("productId") productId: string) {
    return this.inventoryService.removeStockCountLine(id, productId);
  }

  @Post("stock-counts/:id/commit")
  commitStockCountSession(
    @Param("id") id: string,
    @Body() dto: CommitStockCountSessionDto,
    // W-1504 R9 (PR-5c): a count's cost correction names a support session's operator on its cost row.
    @CurrentUser() user: { sub: string; impersonatedBy?: string | null },
  ) {
    return this.inventoryService.commitStockCountSession(id, dto, user);
  }

  @Post("stock-counts/:id/discard")
  discardStockCountSession(@Param("id") id: string) {
    return this.inventoryService.discardStockCountSession(id);
  }

  // ── Cost basis & valuation ──
  @RequirePermission("PRICING", "REPORTS")
  @CostRead("refuse")
  @Get("valuation")
  getValuation(@CurrentUser() user: JwtPayload) {
    // W-2044: the pinned words are enforced in the service, whatever the permissions mode.
    return this.inventoryService.getValuationFor(user);
  }

  @RequirePermission("PRICING")
  @CostRead("price")
  @Patch("products/:id/cost-basis")
  setCostBasis(
    @Param("id") id: string,
    @Body() dto: SetCostBasisDto,
    @CurrentUser() user: JwtPayload & { id: string },
  ) {
    return this.inventoryService.setCostBasis(id, dto, user.id, user.impersonatedBy ?? null, user);
  }

  @RequirePermission("PRICING")
  @CostRead("price")
  @Post("cost-basis/bulk")
  bulkSetCostBasis(
    @Body() dto: BulkSetCostBasisDto,
    @CurrentUser() user: { id: string; impersonatedBy?: string | null },
  ) {
    return this.inventoryService.bulkSetCostBasis(dto, user.id, user.impersonatedBy ?? null);
  }

  // B562 PR-3 (SA-136 §4): TENANT_ADMIN only (platform admin included), dry run by default. The
  // apply path only APPENDS one dated COST_BASIS correction per product whose replayed average
  // differs — it never rewrites a movement — and refuses (reports) any product whose ledger can't
  // account for its stock. Audited on every apply. The web/mobile entry points stay hidden (#931)
  // until this deploys.
  @Post("recompute-costs")
  @Roles(UserRole.TENANT_ADMIN)
  recomputeCosts(@Body() dto: RecomputeCostsDto, @CurrentUser() user: { id: string }) {
    return this.inventoryService.recomputeCosts(dto, user?.id ?? null);
  }

  @Get("suppliers")
  listSuppliers() {
    return this.inventoryService.listSuppliers();
  }

  @Post("suppliers")
  createSupplier(@Body() dto: CreateSupplierDto) {
    return this.inventoryService.createSupplier(dto);
  }

  @Patch("suppliers/:id")
  updateSupplier(@Param("id") id: string, @Body() dto: UpdateSupplierDto) {
    return this.inventoryService.updateSupplier(id, dto);
  }

  // ── Purchase Orders ──
  @Post("purchase-orders")
  async createPO(
    @Body() dto: CreatePurchaseOrderDto,
    @CurrentUser() user: JwtPayload & { id: string },
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    const created = await this.inventoryService.createPurchaseOrder(dto, user.id, idempotencyKey);
    return redactPurchaseOrder(created, await this.inventoryService.costVisibleFor(user));
  }

  @Get("purchase-orders")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  async listPOs(@Query() query: ListPurchaseOrdersDto, @CurrentUser() user: JwtPayload) {
    const page = await this.inventoryService.listPurchaseOrders(query);
    return redactPurchaseOrderPage(page, await this.inventoryService.costVisibleFor(user));
  }

  @Get("purchase-orders/:id")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  async getPO(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    const po = await this.inventoryService.getPurchaseOrder(id);
    return redactPurchaseOrder(po, await this.inventoryService.costVisibleFor(user));
  }

  /**
   * Edit a purchase order. A PARTIAL/RECEIVED order's line edits must carry
   * `reapplyInventory` (true = reverse + re-post stock, false = document-only);
   * see InventoryService.updatePurchaseOrder. Operator-only like the other PO writes.
   */
  @Patch("purchase-orders/:id")
  async updatePO(
    @Param("id") id: string,
    @Body() dto: UpdatePurchaseOrderDto,
    @CurrentUser() user: JwtPayload & { id: string },
  ) {
    const costVisible = await this.inventoryService.costVisibleFor(user);
    const updated = await this.inventoryService.updatePurchaseOrder(id, dto, user.id, costVisible);
    return redactPurchaseOrder(updated, costVisible);
  }

  // W-1477 S3a: no body marks the PO sent; `email: true` emails it to the supplier first (PDF attached) and marks it
  // sent only when the email is delivered.
  @Post("purchase-orders/:id/send")
  async sendPO(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload & { id: string },
    @Body() dto: SendPurchaseOrderDto = {},
  ) {
    const costVisible = await this.inventoryService.costVisibleFor(user);
    // W-2044: the email carries the PDF with its amounts and the recipient can be typed: refused without cost rights.
    if (dto?.email) {
      if (!costVisible) throw costNeededForDocument();
      return this.poSendEmail.send(id, dto.to);
    }
    return redactPurchaseOrder(await this.inventoryService.sendPurchaseOrder(id), costVisible);
  }

  // W-1477 S3a: the PO as a PDF (any status), a signed URL that downloads without a JWT.
  @Get("purchase-orders/:id/pdf")
  async getPOPdf(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    if (!(await this.inventoryService.costVisibleFor(user))) throw costNeededForDocument();
    const url = await this.poPdf.generate(id);
    return { url };
  }

  @Post("purchase-orders/:id/receive")
  async receivePO(
    @Param("id") id: string,
    @Body() dto: ReceivePurchaseOrderDto,
    @CurrentUser() user: JwtPayload & { id: string },
    @Headers("Idempotency-Key") rawIdempotencyKey?: string,
  ) {
    const received = await this.inventoryService.receivePurchaseOrder(
      id,
      dto,
      user.id,
      normalizeReceiptKey(rawIdempotencyKey),
    );
    return redactPurchaseOrder(received, await this.inventoryService.costVisibleFor(user));
  }

  /** W-1482 PR C (C2): operators add an expected charge; the Idempotency-Key header makes a retry safe. */
  @Post("purchase-orders/:id/charges")
  async createPoCharge(
    @Param("id") id: string,
    @Body() dto: CreatePoChargeDto,
    @Headers("Idempotency-Key") rawKey: string | undefined,
    @CurrentUser() user: JwtPayload & { id: string },
  ) {
    const charge = await this.inventoryService.createPoCharge(
      id,
      dto,
      user.id,
      normalizeChargeKey(rawKey),
    );
    return redactPoCharge(charge, await this.inventoryService.costVisibleFor(user));
  }

  /** W-1483 P4b-3: put a bill-backed charge into stock cost; a second post returns the first result. */
  @Post("purchase-orders/:id/charges/:chargeId/post")
  @UseGuards(AddonGuard)
  @RequireAddon("landed_cost")
  async postPoCharge(
    @CurrentUser() user: JwtPayload & { id: string },
    @Param("id") id: string,
    @Param("chargeId") chargeId: string,
  ) {
    const posted = await this.inventoryService.postPoCharge(id, chargeId, user.id);
    return redactPoCharge(posted, await this.inventoryService.costVisibleFor(user));
  }

  /** W-1482 PR C (C2): voiding a charge needs an admin. */
  @Post("purchase-orders/:id/charges/:chargeId/void")
  @Roles(UserRole.TENANT_ADMIN)
  @UseGuards(AddonGuard)
  @RequireAddon("landed_cost")
  async voidPoCharge(
    @Param("id") id: string,
    @Param("chargeId") chargeId: string,
    @CurrentUser() user: JwtPayload & { id: string },
  ) {
    const voided = await this.inventoryService.voidPoCharge(id, chargeId, user.id);
    return redactPoCharge(voided, await this.inventoryService.costVisibleFor(user));
  }

  @Post("purchase-orders/:id/close")
  async closePO(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    const closed = await this.inventoryService.closePurchaseOrder(id);
    return redactPurchaseOrder(closed, await this.inventoryService.costVisibleFor(user));
  }

  /** W-1477 S2b: cancel a DRAFT or SENT PO with nothing received and no live bill (400 otherwise). */
  @Post("purchase-orders/:id/cancel")
  async cancelPO(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    const cancelled = await this.inventoryService.cancelPurchaseOrder(id);
    return redactPurchaseOrder(cancelled, await this.inventoryService.costVisibleFor(user));
  }

  /** W-3632: take back a close or a cancel; an order that is already open comes back as it is. */
  @Post("purchase-orders/:id/reopen")
  async reopenPO(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    const reopened = await this.inventoryService.reopenPurchaseOrder(id);
    return redactPurchaseOrder(reopened, await this.inventoryService.costVisibleFor(user));
  }

  // ── Forecasting ── gated on flag.forecasting; everything else on this controller is core inventory.
  @Get("forecasting")
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("flag.forecasting")
  getForecasting() {
    return this.inventoryService.getForecasting();
  }

  @CostRead(redactProductRow)
  @Patch("products/:productId/reorder-settings")
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("flag.forecasting")
  setReorderPoint(@Param("productId") productId: string, @Body() dto: ReorderSettingsDto) {
    return this.inventoryService.setReorderPoint(productId, dto.reorderPoint, dto.reorderQty);
  }
}
