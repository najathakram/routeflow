import { Global, Module } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { AccessInterceptor } from "../auth/access/access.interceptor";
import { TenantContextService } from "./tenant-context.service";
import { TenantInterceptor } from "./tenant.interceptor";
import { TenantRequiredInterceptor } from "./tenant-required.interceptor";
import { SuperAdminGuard } from "./super-admin.guard";
import { TenantStatusGuard } from "./tenant-status.guard";

/**
 * Global module providing tenant context to the entire application.
 * Import once in AppModule — TenantContextService is available everywhere.
 */
@Global()
@Module({
  providers: [
    TenantContextService,
    SuperAdminGuard,
    TenantStatusGuard,
    {
      provide: APP_INTERCEPTOR,
      useClass: TenantInterceptor,
    },
    // W-767 (SA-908): a SUPER_ADMIN write with no business in the session (DARK: warns; see the interceptor).
    { provide: APP_INTERCEPTOR, useClass: TenantRequiredInterceptor },
    // W-3531: a person with a ready-made access reaches only its open handlers.
    { provide: APP_INTERCEPTOR, useClass: AccessInterceptor },
  ],
  exports: [TenantContextService, SuperAdminGuard, TenantStatusGuard],
})
export class TenantModule {}
