import {
  BadRequestException,
  Body,
  Headers,
  Controller,
  Delete,
  Get,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FilesInterceptor } from "@nestjs/platform-express";
import { memoryStorage } from "multer";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { RequirePlanFlag } from "../billing/require-plan-flag.decorator";
import { ProductsService } from "./products.service";
import { FamilyJoinService } from "./family-join.service";
import { ProductsExportService } from "./products-export.service";
import { ProductOpenOrdersService, clampOpenOrdersLimit } from "./product-open-orders.service";
import { streamCsv } from "./products-export.stream";
import { ExportProductsDto } from "./dto/export-products.dto";
import { CreateProductDto } from "./dto/create-product.dto";
import { UpdateProductDto } from "./dto/update-product.dto";
import { FamilyMovePreviewDto } from "./dto/family-move-preview.dto";
import { ListProductsDto } from "./dto/list-products.dto";
import { ImportProductsDto } from "./dto/import-products.dto";
import { BulkDeleteProductsDto } from "./dto/bulk-delete-products.dto";
import { BulkSetMsrpDto } from "./dto/bulk-set-msrp.dto";
import { redactProductCost } from "../common/cost-fields";
import { MB, uploadLimits } from "../common/upload-limits";

import { RequirePermission, PermissionBase } from "../auth/permissions/permission.decorators";
@RequirePermission("CATALOG")
@Controller("products")
@UseGuards(JwtAuthGuard, RolesGuard)
export class ProductsController {
  constructor(
    private readonly productsService: ProductsService,
    private readonly exporter: ProductsExportService,
    private readonly openOrders: ProductOpenOrdersService,
    @Optional() private readonly familyJoin?: FamilyJoinService,
  ) {}

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get()
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  async findAll(@Query() query: ListProductsDto, @CurrentUser() user: JwtPayload) {
    const [page, costVisible] = await Promise.all([
      this.productsService.findAll(query),
      this.productsService.costVisibleFor(user),
    ]);
    return { ...page, data: page.data.map((p) => redactProductCost(p, costVisible)) };
  }

  // Must be declared before :id to avoid route collision.
  // The filtered catalog as a streamed CSV (never paged, capped, audit-logged). A refused window
  // is a JSON 400 before the first byte; a later failure is reported inside the file itself.
  @Get("export.csv")
  @Roles(UserRole.OPERATOR)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async exportCsv(
    @Query() query: ExportProductsDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const { csv, filename } = await this.exporter.prepare(query, {
      userId: user?.sub ?? null,
      ip: req?.ip ?? null,
      // W-3689: `hideCost` only ever takes cost out; it never gives it to a person without the right
      costVisible: !query.hideCost && (await this.productsService.costVisibleFor(user)),
    });
    await streamCsv(res, filename, csv);
  }

  // Must be declared before :id to avoid route collision
  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("categories")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  listCategories() {
    return this.productsService.listCategories();
  }

  // Row 509: the ids of every product the list filters match (catalog "Select all N matching"), capped at 1,000.
  // Must be declared before :id to avoid route collision.
  @Get("ids")
  @Roles(UserRole.OPERATOR)
  findIds(@Query() query: ListProductsDto) {
    return this.productsService.findIds(query);
  }

  // Must be declared before :id to avoid route collision
  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("barcode/:barcode")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  async findByBarcode(@Param("barcode") barcode: string, @CurrentUser() user: JwtPayload) {
    const product = await this.productsService.findByBarcode(barcode);
    return redactProductCost(product, await this.productsService.costVisibleFor(user));
  }

  /** Open orders still to be billed for this product (the product page's "Open orders" card).
   *  Operational, not analytics: no flag.analytics. `limit` is clamped 1-500 (default 200). */
  @Get(":id/open-orders")
  @Roles(UserRole.OPERATOR)
  getOpenOrders(@Param("id") id: string, @Query("limit") limit?: string) {
    return this.openOrders.getOpenOrders(id, clampOpenOrdersLimit(limit));
  }

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get(":id")
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  async findOne(@Param("id") id: string, @CurrentUser() user: JwtPayload) {
    const product = await this.productsService.findOne(id);
    return redactProductCost(product, await this.productsService.costVisibleFor(user));
  }

  @Post()
  @Roles(UserRole.OPERATOR)
  async create(@Body() dto: CreateProductDto, @CurrentUser() user: JwtPayload) {
    const product = await this.productsService.create(dto, {
      reparentVia: "editor",
      actorId: user.sub ?? null,
      actorName: user.username ?? null,
      impersonatedBy: user.impersonatedBy ?? null,
    });
    // W-3743: a family picked by hand stays; else the new product joins the one its name fits
    const familyJoin = dto.parentProductId ? undefined : await this.joined([product.id], user);
    const view = redactProductCost(product, await this.productsService.costVisibleFor(user));
    return familyJoin ? { ...view, familyJoin } : view;
  }

  private joined(ids: string[], user: JwtPayload) {
    return this.familyJoin?.join(ids, { actorId: user.sub, actorName: user.username ?? null });
  }

  // Must be declared before :id to avoid route collision
  @Post("import")
  @Roles(UserRole.TENANT_ADMIN)
  async importFromZoho(@Body() dto: ImportProductsDto, @CurrentUser() user: JwtPayload) {
    const { createdIds, ...result } = await this.productsService.importFromZoho(dto);
    return { ...result, familyJoin: await this.joined(createdIds, user) };
  }

  // Must be declared before :id to avoid route collision. The primary MSRP
  // bulk-edit path — gated on flag.msrp itself (unlike create/update, which
  // gate only when the DTO carries an msrp key, this route has no other
  // purpose a flag-less tenant needs).
  @RequirePermission("PRICING")
  @Post("msrp/bulk")
  @Roles(UserRole.OPERATOR)
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("flag.msrp")
  bulkSetMsrp(@Body() dto: BulkSetMsrpDto) {
    return this.productsService.bulkSetMsrp(dto);
  }

  // Must be declared before :id to avoid route collision.
  //
  // R1: this is no longer a wipe. clearAll() runs every product through
  // bulkDelete()'s classification, so the confirmation text describes the three
  // real outcomes and the response carries the {deleted, softDeleted, skipped}
  // breakdown rather than a bare count that would under-report the result.
  @Delete("clear-all")
  @Roles(UserRole.TENANT_ADMIN)
  clearAll(@Query("confirm") confirm?: string) {
    if (confirm !== "true") {
      throw new BadRequestException(
        "This action clears the whole catalog: reference-free products are permanently deleted, " +
          "products referenced by an order, invoice or stock record are deactivated instead, and " +
          "products with active order items are skipped. Pass ?confirm=true to proceed.",
      );
    }
    return this.productsService.clearAll();
  }

  // Must be declared before :id to avoid route collision
  @Delete("bulk")
  @Roles(UserRole.OPERATOR)
  bulkDelete(@Body() dto: BulkDeleteProductsDto) {
    return this.productsService.bulkDelete(dto.ids);
  }

  @Patch(":id")
  @Roles(UserRole.OPERATOR)
  async update(
    @Param("id") id: string,
    @Body() dto: UpdateProductDto,
    @CurrentUser() user: JwtPayload,
    @Headers("user-agent") userAgent?: string,
  ) {
    // SA-797a: the one "client" writer: a pack field without its expected twin is an echo or a 409.
    const product = await this.productsService.update(id, dto, {
      packPrecondition: "client",
      reparentVia: "editor",
      costVia: "STAFF", // W-1504 R9: a cost edit here is audited as a staff change
      clientAgent: userAgent ?? null,
      actorId: user.sub ?? null,
      actorName: user.username ?? null,
      impersonatedBy: user.impersonatedBy ?? null,
      viewer: user, // W-2159: who may pin a cost
    });
    return redactProductCost(product, await this.productsService.costVisibleFor(user));
  }

  /** SA-1082 A-1: who a family price save would ask about. A read: it writes nothing. */
  @Post(":id/family-moves/preview")
  @Roles(UserRole.OPERATOR)
  previewFamilyMove(@Param("id") id: string, @Body() dto: FamilyMovePreviewDto) {
    return this.productsService.previewFamilyMove(id, dto);
  }

  @Delete(":id")
  @Roles(UserRole.OPERATOR)
  async remove(
    @Param("id") id: string,
    @Query("confirmCascade") confirmCascade: string | undefined,
    @CurrentUser() user: JwtPayload,
  ) {
    const archived = await this.productsService.remove(id, {
      confirmCascade: confirmCascade === "true",
    });
    return redactProductCost(archived, await this.productsService.costVisibleFor(user));
  }

  // ─── Image endpoints (declared after :id to avoid prefix collision) ──────────

  @Post(":id/images")
  @Roles(UserRole.OPERATOR)
  @UseInterceptors(
    FilesInterceptor("files", 10, {
      storage: memoryStorage(),
      limits: uploadLimits(MB(10)), // 10 MB per file
      fileFilter: (_req, file, cb) => {
        // RF-076/RF-157: Strict MIME allowlist — only safe raster image types accepted.
        // SVG is explicitly blocked (can embed JS). Any other type is also rejected.
        const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
        if (!ALLOWED_IMAGE_MIMES.has(file.mimetype)) {
          cb(
            new BadRequestException(
              `File type "${file.mimetype}" is not permitted. Allowed types: JPEG, PNG, WEBP.`,
            ),
            false,
          );
          return;
        }
        cb(null, true);
      },
    }),
  )
  async uploadImages(
    @Param("id") id: string,
    @UploadedFiles() files: Express.Multer.File[],
    @Body() body: { focalX?: string | string[]; focalY?: string | string[] },
  ) {
    // Multer + multipart: when one focal field per file is sent the form
    // engine collapses single values to strings and multiples to arrays.
    // Normalise to a per-index lookup. Missing/invalid → centre default.
    const focalXs = toArray(body.focalX);
    const focalYs = toArray(body.focalY);
    const results = await Promise.all(
      files.map((f, i) => {
        const x = parseFinite(focalXs[i]);
        const y = parseFinite(focalYs[i]);
        const focal = x !== null && y !== null ? { x, y } : undefined;
        return this.productsService.uploadImage(id, f.buffer, f.originalname, f.mimetype, focal);
      }),
    );
    return { uploaded: results };
  }

  @Delete(":id/images")
  @Roles(UserRole.OPERATOR)
  deleteImage(@Param("id") id: string, @Body() dto: { key: string }) {
    return this.productsService.deleteImage(id, dto.key);
  }
}

function toArray(v: string | string[] | undefined): (string | undefined)[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function parseFinite(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
