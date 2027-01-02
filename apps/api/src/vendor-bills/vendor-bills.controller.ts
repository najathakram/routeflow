import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Logger,
  Param,
  ParseFloatPipe,
  Patch,
  Post,
  Query,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
  Headers,
} from "@nestjs/common";
import { optionalIdempotencyKey } from "../orders/counter-sale/required-idempotency-key";
import { FilesInterceptor } from "@nestjs/platform-express";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { RequirePlanFlag } from "../billing/require-plan-flag.decorator";
import { AddonGuard } from "../billing/addon.guard";
import { RequireAddon } from "../billing/require-addon.decorator";
import { VendorBillsService } from "./vendor-bills.service";
import { CreateVendorBillDto } from "./dto/create-vendor-bill.dto";
import { UpdateVendorBillDto } from "./dto/update-vendor-bill.dto";
import { RecordVendorBillPaymentDto } from "./dto/record-vendor-bill-payment.dto";
import { CorrectBillPaymentDto } from "./dto/correct-bill-payment.dto";
import { CheckVendorBillDuplicateDto } from "./dto/check-vendor-bill-duplicate.dto";
import { ReceiveVendorBillDto } from "./dto/receive-vendor-bill.dto";
import { SaveProductMappingDto } from "./dto/save-product-mapping.dto";
import { VoidVendorBillDto } from "./dto/void-vendor-bill.dto";
import { assertReasonGiven } from "../audit/audit-event";
import { RecordSupplierPaymentDto } from "./dto/supplier-payment.dto";
import { MB, uploadLimits } from "../common/upload-limits";
import { CostRead, redactLastPrices } from "../common/cost-fields";

import { RequirePermission } from "../auth/permissions/permission.decorators";
// OPERATOR-only end to end. AddonGuard passes handlers without @RequireAddon
// metadata — only the AI scan endpoint below is addon-gated.
@RequirePermission("FINANCE")
@Controller("vendor-bills")
@UseGuards(JwtAuthGuard, RolesGuard, PlanFlagGuard, AddonGuard)
@Roles(UserRole.OPERATOR)
@RequirePlanFlag("flag.ap_bills")
export class VendorBillsController {
  private readonly logger = new Logger(VendorBillsController.name);

  constructor(private readonly vendorBillsService: VendorBillsService) {}

  @Post() create(
    @Body() dto: CreateVendorBillDto,
    @CurrentUser() user: { id: string },
    @Headers("idempotency-key") rawKey?: string,
  ) {
    return this.vendorBillsService.create(dto, user.id, optionalIdempotencyKey(rawKey));
  }

  @Get() findAll(
    @Query("supplierId") supplierId?: string,
    @Query("status") status?: string,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
    @Query("search") search?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @Query("needsMapping") needsMapping?: string,
  ) {
    return this.vendorBillsService.findAll(
      supplierId,
      status,
      dateFrom,
      dateTo,
      search,
      page ? +page : 1,
      limit ? +limit : 20,
      needsMapping === "true",
    );
  }

  // AI OCR is entitlement-gated (owner decision 2026-08-28) — OCR_ADDON in
  // packages/types is the client-side mirror of this key.
  @Post("scan-invoice")
  @RequireAddon("ocr")
  @UseInterceptors(
    // Up to 10 pages, 25MB per file, under the field name `images` (multer
    // matches the field name exactly — clients MUST use "images").
    FilesInterceptor("images", 10, { limits: uploadLimits(MB(25)) }),
  )
  async scanInvoice(
    @UploadedFiles() files: Express.Multer.File[],
    @CurrentUser() user: { id: string },
  ) {
    if (!files || files.length === 0) {
      throw new BadRequestException("No file provided");
    }
    // Multer's fileSize limit is per file only — cap the aggregate so 10×25MB
    // can't buffer 250MB in memory / ship an oversized payload to Anthropic.
    const totalBytes = files.reduce((s, f) => s + (f.size ?? f.buffer?.length ?? 0), 0);
    if (totalBytes > 60 * 1024 * 1024) {
      throw new BadRequestException(
        "Combined upload is too large (max 60MB per scan). Split the pages across scans.",
      );
    }
    const allowed = [
      "image/jpeg",
      "image/png",
      "image/gif",
      "image/webp",
      "image/heic",
      "image/heif",
      "application/pdf",
    ];
    for (const f of files) {
      const mt = f.mimetype || "image/jpeg";
      if (!allowed.includes(mt)) {
        throw new BadRequestException(
          `Unsupported file type "${mt}" — accepted: JPEG, PNG, WebP, GIF, HEIC, PDF`,
        );
      }
    }
    const result = await this.vendorBillsService.scanInvoice(
      files.map((f) => ({
        buffer: f.buffer,
        mimeType: f.mimetype || "image/jpeg",
        fileName: f.originalname,
        size: f.size,
      })),
      user.id,
    );
    // Added here, not inside the shared scan: the batch import stores its answer and needs no bill access.
    // The scan is paid for and done: a failed warning lookup is no warning, never a failed scan.
    const sameLinesBills = await this.vendorBillsService
      .sameLinesBills(result.scanId as string | null)
      .catch((e: Error) => {
        this.logger.error(`scanInvoice: same-lines lookup failed: ${e.message}`);
        return [];
      });
    return { ...result, sameLinesBills };
  }

  // Must be before :id routes
  @Post("check-duplicate") checkDuplicate(@Body() dto: CheckVendorBillDuplicateDto) {
    return this.vendorBillsService.checkDuplicate(dto);
  }

  // Scan history — must be before the :id routes or "scans" is read as a bill id.
  @Get("scans") listScans(
    @Query("status") status?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
  ) {
    return this.vendorBillsService.listScans(status, page ? +page : 1, limit ? +limit : 20);
  }

  @Get("scans/:id") getScan(@Param("id") id: string) {
    return this.vendorBillsService.getScan(id);
  }

  // W-2213: the unit this supplier last billed each product in (comma list, at most 200). Before :id.
  @Get("last-units") lastUnits(
    @Query("supplierId") supplierId?: string,
    @Query("productIds") productIds?: string,
  ) {
    return this.vendorBillsService.lastBilledUnits(supplierId ?? "", (productIds ?? "").split(","));
  }

  @Get("last-prices") // W-3053. Before :id.
  @CostRead(redactLastPrices)
  lastBilledPrices(@Query("supplierId") supplierId?: string) {
    return this.vendorBillsService.lastBilledPrices(supplierId ?? "");
  }

  // Product mapping memory — must be before :id routes
  @Post("product-mappings")
  saveProductMapping(@Body() dto: SaveProductMappingDto) {
    return this.vendorBillsService.saveProductMapping(
      dto.supplierName,
      dto.rawDescription,
      dto.productId,
    );
  }

  @Get("product-mappings")
  getProductMappings(@Query("supplierName") supplierName: string) {
    if (!supplierName) throw new BadRequestException("supplierName is required");
    return this.vendorBillsService.getProductMappings(supplierName);
  }

  // Supplier-level payment allocation — the AP mirror of
  // POST /invoices/payments/record. Must be before the :id routes.
  @Post("payments/record") recordSupplierPayment(
    @Body() dto: RecordSupplierPaymentDto,
    @CurrentUser() user: { id: string },
    @Headers("idempotency-key") rawKey?: string,
  ) {
    const key = optionalIdempotencyKey(rawKey);
    return this.vendorBillsService.recordSupplierPayment(dto, user.id, key);
  }

  // Running-balance statement for one supplier. Must be before the :id routes.
  @Get("suppliers/:supplierId/statement") getSupplierStatement(
    @Param("supplierId") supplierId: string,
  ) {
    return this.vendorBillsService.getSupplierStatement(supplierId);
  }

  // W-1477: PO vs received vs billed. Must be before :id or it is swallowed.
  @Get("po-reconciliation/:poId") getPoReconciliation(@Param("poId") poId: string) {
    return this.vendorBillsService.getPoReconciliation(poId);
  }

  @Get(":id") findOne(@Param("id") id: string) {
    return this.vendorBillsService.findOne(id);
  }

  @Patch(":id") updateBill(
    @Param("id") id: string,
    @Body() dto: UpdateVendorBillDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.vendorBillsService.update(id, dto, user.id);
  }

  @Post(":id/receive") receive(
    @Param("id") id: string,
    @Body() dto: ReceiveVendorBillDto | undefined,
    @CurrentUser() user: { id: string },
    @Headers("idempotency-key") rawKey?: string,
  ) {
    return this.vendorBillsService.receive(
      id,
      dto,
      user.id,
      undefined,
      optionalIdempotencyKey(rawKey),
    );
  }

  @Post(":id/revert-to-draft") revertToDraft(
    @Param("id") id: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.vendorBillsService.revertToDraft(id, user.id);
  }

  @Post(":id/void") voidBill(
    @Param("id") id: string,
    @Body() dto: VoidVendorBillDto,
    @CurrentUser() user: { id: string },
  ) {
    assertReasonGiven(dto?.reason); // W-1504 Flip
    return this.vendorBillsService.voidBill(id, user.id, dto?.reason);
  }

  @Post(":id/payments") recordPayment(
    @Param("id") id: string,
    @Body() dto: RecordVendorBillPaymentDto,
    @CurrentUser() user: { id: string },
    @Headers("idempotency-key") rawKey?: string,
  ) {
    const key = optionalIdempotencyKey(rawKey);
    return this.vendorBillsService.recordPayment(id, dto, user.id, key);
  }

  // B288: the exit for a 409 BILL_HAS_PAYMENTS — hold one cash payment as a supplier credit dated at the payment.
  @Post(":id/payments/:paymentId/move-to-credit") movePaymentToCredit(
    @Param("id") id: string,
    @Param("paymentId") paymentId: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.vendorBillsService.movePaymentToSupplierCredit(id, paymentId, user.id);
  }

  // W-3629: what a new amount (none: as it is; 0: removed) does to this bill, the supplier's credit and other bills.
  @Get(":id/payments/:paymentId/impact") paymentImpact(
    @Param("id") id: string,
    @Param("paymentId") paymentId: string,
    @Query("amount", new ParseFloatPipe({ optional: true })) amount?: number,
  ) {
    return this.vendorBillsService.billPaymentImpact(id, paymentId, amount);
  }

  @Patch(":id/payments/:paymentId") correctPayment(
    @Param("id") id: string,
    @Param("paymentId") paymentId: string,
    @Body() dto: CorrectBillPaymentDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.vendorBillsService.correctBillPayment(id, paymentId, dto, user.id);
  }

  @Delete(":id/payments/:paymentId") removePayment(
    @Param("id") id: string,
    @Param("paymentId") paymentId: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.vendorBillsService.correctBillPayment(id, paymentId, null, user.id);
  }

  @Delete(":id") deleteBill(@Param("id") id: string, @CurrentUser() user: { id: string }) {
    return this.vendorBillsService.delete(id, user.id);
  }

  @Delete() bulkDelete(@Body() dto: { ids: string[] }, @CurrentUser() user: { id: string }) {
    return this.vendorBillsService.bulkDelete(dto.ids, user.id);
  }
}
