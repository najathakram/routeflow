/// <reference types="multer" />
import {
  Controller,
  Post,
  Get,
  Delete,
  Param,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  HttpCode,
  HttpStatus,
  BadRequestException,
  Body,
  ParseEnumPipe,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { recorderOf } from "../invoices/payment-row-writer";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { UserRole } from "@prisma/client";
import { ImportService } from "./import.service";
import { parseInventoryExpectations } from "./inventory-import";
import type { ImportCostIsPer } from "@routeflow/types";
import { COST_IS_PER, parseCostRows } from "./import-cost-per-box";
import { ProductImportJobService } from "./product-import-job.service";
import { MB, uploadLimits } from "../common/upload-limits";
import type { JwtPayload } from "../auth/jwt-payload.interface";

@Controller("import")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.TENANT_ADMIN)
export class ImportController {
  constructor(
    private readonly importService: ImportService,
    private readonly jobs: ProductImportJobService,
  ) {}

  @Post("contacts")
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor("file", { limits: uploadLimits(MB(10)) }))
  importContacts(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: JwtPayload,
    @Query("dryRun") dryRun?: string,
  ) {
    if (!file) throw new BadRequestException("No file uploaded");
    return this.importService.importContacts(file.buffer, user.sub, {
      dryRun: dryRun === "true",
      fileName: file.originalname,
    });
  }

  @Post("invoices")
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor("file", { limits: uploadLimits(MB(50)) }))
  importInvoices(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: JwtPayload) {
    const { buffer, by } = this.paymentUpload(file, user);
    return this.importService.importInvoices(buffer, user.sub, by, user.impersonatedBy);
  }

  @Post("payments")
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor("file", { limits: uploadLimits(MB(10)) }))
  importPayments(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: JwtPayload) {
    const { buffer, by } = this.paymentUpload(file, user);
    return this.importService.importPayments(buffer, user.sub, by);
  }

  /** The shared front of the two payment-writing imports: the file check, then the IMPORT recorder (K2a). */
  private paymentUpload(file: Express.Multer.File | undefined, user: JwtPayload) {
    if (!file) throw new BadRequestException("No file uploaded");
    return { buffer: file.buffer, by: recorderOf(user, "IMPORT") };
  }

  @Post("expenses")
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor("file", { limits: uploadLimits(MB(10)) }))
  importExpenses(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: JwtPayload) {
    if (!file) throw new BadRequestException("No file uploaded");
    return this.importService.importExpenses(file.buffer, user.sub);
  }

  /** List the 20 most recent expense import batches (with counts and totals). */
  @Get("expenses/batches")
  listExpenseBatches() {
    return this.importService.listExpenseBatches();
  }

  /**
   * Repair: convert any existing INVENTORY_PURCHASE expenses that were imported
   * before vendor-bill creation was added. Safe to call multiple times.
   */
  @Post("expenses/repair-inventory")
  @HttpCode(HttpStatus.OK)
  repairInventoryPurchaseExpenses() {
    return this.importService.repairInventoryPurchaseExpenses();
  }

  /**
   * Roll back an entire expense import batch by soft-deleting every expense
   * that was created in that batch. Safe to call multiple times.
   */
  @Delete("expenses/batch/:batchId")
  @HttpCode(HttpStatus.OK)
  rollbackExpenseBatch(@Param("batchId") batchId: string) {
    return this.importService.rollbackExpenseBatch(batchId);
  }

  @Post("products")
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor("file", { limits: uploadLimits(MB(10)) }))
  importProducts(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: JwtPayload,
    @Query("dryRun") dryRun?: string,
    @Query("costIsPer", new ParseEnumPipe(COST_IS_PER, { optional: true }))
    costIsPer?: ImportCostIsPer,
    @Body("costRows") costRows?: string,
  ) {
    if (!file) throw new BadRequestException("No file uploaded");
    return this.importService.importProducts(file.buffer, user.sub, {
      dryRun: dryRun === "true",
      costIsPer,
      costRows: parseCostRows(costRows),
      // W-1504 R9: a support-run import names the support user on its audit rows (cost rows and the summary row)
      impersonatedBy: user.impersonatedBy ?? null,
      fileName: file.originalname,
      // a large regrouping apply is queued (SA-823 section 5); the preview is always synchronous
      allowBackground: true,
    });
  }

  /** SA-823 section 5: progress and result of a queued product-import apply (tenant-scoped). */
  @Get("products/jobs/:id")
  productImportJob(@Param("id") id: string) {
    return this.jobs.status(id);
  }

  @Post("inventory")
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor("file", { limits: uploadLimits(MB(10)) }))
  importInventory(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: JwtPayload,
    @Query("dryRun") dryRun?: string,
    @Body("expect") expect?: string,
  ) {
    if (!file) throw new BadRequestException("No file uploaded");
    // B1562 PR-1: `dryRun=true` previews; a commit may carry the preview's per-row expectations (drift rule).
    return this.importService.importInventory(file.buffer, user.sub, {
      dryRun: dryRun === "true",
      expect: parseInventoryExpectations(expect),
    });
  }

  @Post("expense-suppliers")
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor("file", { limits: uploadLimits(MB(10)) }))
  importExpenseSuppliers(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException("No file uploaded");
    return this.importService.importExpenseSuppliers(file.buffer);
  }

  /**
   * Mark supplier-only customers: find customers with no orders whose name
   * matches an existing supplier, and flag them supplierOnly=true so they
   * are hidden from the Customers list but their data is preserved.
   */
  @Post("contacts/mark-supplier-only")
  @HttpCode(HttpStatus.OK)
  markSupplierOnlyCustomers() {
    return this.importService.markSupplierOnlyCustomers();
  }

  /**
   * Diagnose: find customers with a zohoContactId that belong to a different
   * (or null) tenant — i.e. orphaned from a super-admin import.
   */
  @Get("contacts/orphans")
  diagnoseOrphanedContacts(@CurrentUser() user: JwtPayload) {
    if (!user.tenantId) throw new BadRequestException("No tenant context");
    return this.importService.diagnoseOrphanedContacts(user.tenantId);
  }

  /**
   * Repair: adopt all orphaned Zoho contacts into the current tenant.
   * Use after confirming via GET /import/contacts/orphans.
   */
  @Post("contacts/adopt-orphans")
  @HttpCode(HttpStatus.OK)
  adoptOrphanedContacts(@CurrentUser() user: JwtPayload) {
    if (!user.tenantId) throw new BadRequestException("No tenant context");
    return this.importService.adoptOrphanedContacts(user.tenantId);
  }
}
