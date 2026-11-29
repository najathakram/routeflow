import { CanActivate, Injectable, NotFoundException } from "@nestjs/common";

/** The env var that turns the history-import routes on (SA-1343 d). Anything but the exact word `true` leaves them off. */
export const LEGACY_IMPORT_SWITCH_ENV = "LEGACY_IMPORT_ENABLED";

export const legacyImportEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env[LEGACY_IMPORT_SWITCH_ENV] === "true";

/**
 * SA-1343 (d): upload, the queue, file storage and staging are reachable by any TENANT_ADMIN, for a feature that cannot post
 * yet. Until the owner turns it on, every route answers the same plain 404 an unknown route does. It is not a plan flag
 * (placing it on a plan is the owner's later call). Read per request, so the switch needs no restart in a test.
 */
@Injectable()
export class LegacyImportSwitchGuard implements CanActivate {
  canActivate(): boolean {
    if (!legacyImportEnabled()) throw new NotFoundException();
    return true;
  }
}
