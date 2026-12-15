import { Module } from "@nestjs/common";
import { InventoryModule } from "../inventory/inventory.module";
import { OpsDashboardController } from "./ops-dashboard.controller";

@Module({ imports: [InventoryModule], controllers: [OpsDashboardController] })
export class OpsDashboardModule {}
