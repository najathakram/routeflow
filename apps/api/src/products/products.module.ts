import { Module } from "@nestjs/common";
import { ProductFamiliesController } from "./product-families.controller";
import { ProductFamiliesService } from "./product-families.service";
import { FamilyJoinService } from "./family-join.service";
import { ProductFamilyLinksService } from "./product-family-links.service";
import { ProductCategoryPressController } from "./product-category-press.controller";
import { ProductCategoryPressService } from "./product-category-press.service";
import { ProductsController } from "./products.controller";
import { ProductPortalVisibilityController } from "./product-portal-visibility.controller";
import { ProductPortalVisibilityService } from "./product-portal-visibility.service";
import { ProductsService } from "./products.service";
import { ProductCustomerPricesService } from "./product-customer-prices.service";
import { ProductPriceGridService } from "./product-price-grid.service";
import { ProductPriceWriteService } from "./product-price-write.service";
import { ProductPricingController } from "./product-pricing.controller";
import { ProductUnitsController } from "./product-units.controller";
import { ProductUnitsService } from "./product-units.service";
import { RecipesController } from "./recipes.controller";
import { RecipesService } from "./recipes.service";
import { ProductsExportService } from "./products-export.service";
import { ProductOpenOrdersService } from "./product-open-orders.service";
import { SalesFactsModule } from "../sales-facts/sales-facts.module";
import { AuthModule } from "../auth/auth.module";
import { StorageModule } from "../storage/storage.module";
import { BillingModule } from "../billing/billing.module";
import { SystemConfigModule } from "../system-config/system-config.module";
import { GatewaysModule } from "../gateways/gateways.module";

@Module({
  imports: [
    AuthModule,
    StorageModule,
    BillingModule,
    SystemConfigModule,
    GatewaysModule,
    SalesFactsModule,
  ],
  controllers: [
    ProductPortalVisibilityController,
    ProductFamiliesController,
    ProductCategoryPressController,
    ProductsController,
    ProductUnitsController,
    ProductPricingController,
    RecipesController,
  ],
  providers: [
    ProductsService,
    ProductPortalVisibilityService,
    ProductFamiliesService,
    ProductFamilyLinksService,
    ProductCategoryPressService,
    FamilyJoinService,
    ProductUnitsService,
    ProductPriceGridService,
    ProductPriceWriteService,
    ProductCustomerPricesService,
    RecipesService,
    ProductsExportService,
    ProductOpenOrdersService,
  ],
  exports: [ProductsService, ProductFamiliesService, FamilyJoinService],
})
export class ProductsModule {}
