import { Global, Module } from "@nestjs/common";
import { OperatorPermissionsService } from "./operator-permissions.service";
import { OperatorPermissionsWriter } from "./operator-permissions-write";

// Global so every module's `RolesGuard` can resolve the permission service (spec §4.1) without importing this module.
@Global()
@Module({
  providers: [OperatorPermissionsService, OperatorPermissionsWriter],
  exports: [OperatorPermissionsService, OperatorPermissionsWriter],
})
export class OperatorPermissionsModule {}
