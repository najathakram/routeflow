import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { MigrationSource, UserRole } from "@prisma/client";
import { IsEnum, IsIn, IsISO8601, IsOptional, Matches } from "class-validator";
import { CurrentUser } from "../../auth/decorators/current-user.decorator";
import { Roles } from "../../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../auth/guards/roles.guard";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { MB, uploadLimits } from "../../common/upload-limits";
import { DATE_ORDERS, type DateOrder } from "../parse/parse-date";
import { LegacyImportSwitchGuard } from "../stage/legacy-import-switch";
import { OpeningItemsService } from "./opening-items.service";

/** An open-items file is one row per open document: small, read in memory. */
export const MAX_OPEN_ITEMS_BYTES = MB(10);

export class UploadOpeningItemsDto {
  /** The last day the old books cover (`yyyy-mm-dd`); the tenant's today when absent. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  cutoverDate?: string;

  @IsOptional()
  @IsEnum(MigrationSource)
  source?: MigrationSource;

  /** The date order a person chose when the file could not decide it (an allow-list). */
  @IsOptional()
  @IsIn(DATE_ORDERS)
  dateOrder?: DateOrder;
}

/**
 * IF-3a: opening balances, staging only (nothing here posts or moves money). Same guards as the history-import routes; the
 * service adds the tenant key `import_opening_balances` (404 unless "on"). Issues and their CSV are the history routes'
 * `batches/:id/issues(.csv)`.
 */
@Controller("legacy-import/opening-items")
@UseGuards(LegacyImportSwitchGuard, JwtAuthGuard, RolesGuard)
@Roles(UserRole.TENANT_ADMIN)
export class OpeningItemsController {
  constructor(private readonly openingItems: OpeningItemsService) {}

  @Post()
  @UseInterceptors(FileInterceptor("file", { limits: uploadLimits(MAX_OPEN_ITEMS_BYTES) }))
  upload(
    @Body() dto: UploadOpeningItemsDto,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: JwtPayload,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException({
        code: API_ERROR_CODES.LEGACY_IMPORT_FILE_INVALID,
        message: "No file uploaded.",
      });
    }
    return this.openingItems.upload(
      user.sub,
      { cutoverDate: dto.cutoverDate, source: dto.source, dateOrder: dto.dateOrder },
      { bytes: file.buffer, fileName: file.originalname },
    );
  }

  @Get("current")
  current() {
    return this.openingItems.current();
  }

  @Get(":id")
  get(@Param("id") id: string) {
    return this.openingItems.summary(id);
  }
}
