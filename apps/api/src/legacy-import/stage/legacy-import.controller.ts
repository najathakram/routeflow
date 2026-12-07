import { tmpdir } from "os";
import { unlink } from "fs/promises";
import { Readable } from "stream";
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { UserRole } from "@prisma/client";
import { diskStorage } from "multer";
import { IsIn, IsISO8601, IsOptional, Matches } from "class-validator";
import { CurrentUser } from "../../auth/decorators/current-user.decorator";
import { Roles } from "../../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../auth/guards/roles.guard";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { uploadLimits } from "../../common/upload-limits";
import { DATE_ORDERS, type DateOrder } from "../parse/parse-date";
import { LegacyBatchService } from "./legacy-batch.service";
import { LegacyImportSwitchGuard } from "./legacy-import-switch";
import { MAX_UPLOAD_BYTES } from "./stage-constants";

export class StartLegacyBatchDto {
  /** The date order a person chose when the file could not decide it (an allow-list, never free text). */
  @IsOptional()
  @IsIn(DATE_ORDERS)
  dateOrder?: DateOrder;
}

export class CreateLegacyBatchDto {
  /** The last day the old books cover (`yyyy-mm-dd`); documents dated after it are held, not staged. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  // a real calendar day: 2025-02-30 and 2025-13-45 are 400s here, not a 500 from the database
  @IsISO8601({ strict: true })
  cutoverDate?: string;
}

/**
 * W-1437 A3: the history-import routes (stage 1: nothing here posts or moves money). Owner/admin only. A route's batch id
 * is read through the tenant-scoped client, so another business's id is a 404.
 */
@Controller("legacy-import/batches")
@UseGuards(LegacyImportSwitchGuard, JwtAuthGuard, RolesGuard)
@Roles(UserRole.TENANT_ADMIN)
export class LegacyImportController {
  constructor(private readonly batches: LegacyBatchService) {}

  @Post()
  create(@Body() dto: CreateLegacyBatchDto, @CurrentUser() user: JwtPayload) {
    return this.batches.create(user.sub, { cutoverDate: dto.cutoverDate });
  }

  @Get()
  list() {
    return this.batches.list();
  }

  @Get(":id")
  get(@Param("id") id: string) {
    return this.batches.view(id);
  }

  /** The file goes to disk as it arrives (multer disk storage), is hashed and stored by stream, and the temp copy is removed. */
  @Post(":id/files")
  @UseInterceptors(
    FileInterceptor("file", {
      storage: diskStorage({ destination: tmpdir() }),
      limits: uploadLimits(MAX_UPLOAD_BYTES),
    }),
  )
  async addFile(@Param("id") id: string, @UploadedFile() file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException({
        code: API_ERROR_CODES.LEGACY_IMPORT_FILE_INVALID,
        message: "No file uploaded.",
      });
    }
    try {
      return await this.batches.addFile(id, {
        path: file.path,
        originalname: file.originalname,
        size: file.size,
      });
    } finally {
      await unlink(file.path).catch(() => undefined);
    }
  }

  @Post(":id/start")
  @HttpCode(HttpStatus.ACCEPTED)
  start(@Param("id") id: string, @Body() dto: StartLegacyBatchDto) {
    return this.batches.start(id, dto?.dateOrder);
  }

  @Get(":id/issues")
  issues(
    @Param("id") id: string,
    @Query("cursor") cursor?: string,
    @Query("severity") severity?: string,
    @Query("fileId") fileId?: string,
  ) {
    return this.batches.issues(id, { cursor, severity, fileId });
  }

  @Get(":id/issues.csv")
  async issuesCsv(@Param("id") id: string, @Res({ passthrough: true }) res: any) {
    const lines = this.batches.issueCsv(id);
    // the first line is read before the headers are set, so a missing batch is still a plain 404
    const first = await lines.next();
    res.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="import-issues.csv"',
    });
    const rest = (async function* () {
      if (!first.done) yield first.value;
      yield* lines;
    })();
    return new StreamableFile(Readable.from(rest));
  }

  @Post(":id/confirm")
  @HttpCode(HttpStatus.OK)
  confirm(@Param("id") id: string) {
    return this.batches.confirm(id);
  }

  @Delete(":id")
  remove(@Param("id") id: string) {
    return this.batches.remove(id);
  }
}
