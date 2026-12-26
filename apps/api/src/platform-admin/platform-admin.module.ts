import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { PlatformAdminController } from "./platform-admin.controller";
import { PlatformAdminService } from "./platform-admin.service";
import { FeatureConfigController } from "../billing/feature-config.controller";
import { PlatformSettingsController } from "./platform-settings.controller";
import { PolicyModule } from "../policy/policy.module";
import { FeatureChangeService } from "./feature-change.service";
import { PlatformConfigService } from "./platform-config.service";
import { TenantMirrorService } from "./tenant-mirror.service";
import { WorkspaceIdController } from "./workspace-id.controller";
import { WorkspaceIdService } from "./workspace-id.service";
import { PlatformAdminBuyersController } from "./platform-admin-buyers.controller";
import { PlatformAdminBuyersService } from "./platform-admin-buyers.service";
import { RfInvoicesController } from "./rf-invoices.controller";
import { CatchupAdminController } from "./catchup-admin.controller";
import { AutoLocksAdminController } from "./auto-locks-admin.controller";
import { AiUsageAdminController } from "./ai-usage-admin.controller";
import { AiUsageAdminService } from "./ai-usage-admin.service";
import { EntitlementSweepController } from "./entitlement-sweep.controller";
import { StaffRefundController } from "./staff-refund.controller";
import { PayRequestController } from "./pay-request.controller";
import { StaffRefundService } from "./staff-refund.service";
import { RfInvoicesAdminService } from "./rf-invoices.service";
import { AppConfig } from "../config/configuration";
import { EmailModule } from "../email/email.module";
import { BillingModule } from "../billing/billing.module";
import { TenantsModule } from "../tenants/tenants.module";

@Module({
  imports: [
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfig>) => {
        const jwt = config.get<AppConfig["jwt"]>("jwt")!;
        return {
          secret: jwt.secret,
          signOptions: { expiresIn: jwt.expiresIn as any },
        };
      },
    }),
    EmailModule,
    BillingModule,
    PolicyModule,
    TenantsModule,
  ],
  controllers: [
    PlatformAdminController,
    PlatformAdminBuyersController,
    WorkspaceIdController,
    RfInvoicesController,
    CatchupAdminController,
    AutoLocksAdminController,
    AiUsageAdminController,
    EntitlementSweepController,
    StaffRefundController,
    PayRequestController,
    PlatformSettingsController, // W-1954 A5-api: the reviewable platform settings write
    FeatureConfigController, // W-1954 A1: moved here so the mode PUT can use FeatureChangeService
  ],
  providers: [
    PlatformAdminService,
    FeatureChangeService,
    PlatformConfigService,
    TenantMirrorService,
    WorkspaceIdService,
    PlatformAdminBuyersService,
    RfInvoicesAdminService,
    AiUsageAdminService,
    StaffRefundService,
  ],
  exports: [PlatformConfigService],
})
export class PlatformAdminModule {}
