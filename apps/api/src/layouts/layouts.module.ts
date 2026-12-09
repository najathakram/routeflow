import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module";
import { LayoutsController } from "./layouts.controller";
import { SurfaceLayoutStore } from "./surface-layout-store";

/** W-1497 PR-A: saved screen layouts. The store is exported for W-1499 T8b (NAV ROLE rows) and T3c. */
@Module({
  imports: [PrismaModule],
  controllers: [LayoutsController],
  providers: [SurfaceLayoutStore],
  exports: [SurfaceLayoutStore],
})
export class LayoutsModule {}
