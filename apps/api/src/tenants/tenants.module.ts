import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { BullModule } from "@nestjs/bull";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { TenantsService } from "./tenants.service";
import { TenantsController } from "./tenants.controller";
import { PublicTenantsController } from "./public-tenants.controller";
import { PublicPlacesController } from "./public-places.controller";
import { SIGNUP_MAIL_QUEUE } from "../common/address-request-queue";
import { SignupMailProcessor } from "./signup-mail.processor";
import { EmailModule } from "../email/email.module";
import { StorageModule } from "../storage/storage.module";
import { BillingModule } from "../billing/billing.module";
import { PolicyModule } from "../policy/policy.module";

@Module({
  imports: [
    EmailModule,
    StorageModule,
    BillingModule,
    PolicyModule,
    BullModule.registerQueue({ name: SIGNUP_MAIL_QUEUE }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>("jwt.secret"),
        signOptions: { expiresIn: "24h" },
      }),
    }),
  ],
  controllers: [TenantsController, PublicTenantsController, PublicPlacesController],
  providers: [TenantsService, SignupMailProcessor],
  exports: [TenantsService],
})
export class TenantsModule {}
