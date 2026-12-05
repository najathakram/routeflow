import type { Logger } from "@nestjs/common";
import type { PrismaService } from "../prisma/prisma.service";
import type { StorageService } from "../storage/storage.service";
import type { StatementTenantInfo } from "../buyer/statement-pdf-shared";
import { resolveZone } from "./tenant-time-zone";

/**
 * The letterhead data for a tenant PDF: the tenant's config plus its logo as a data URI (a logo that fails to load is
 * skipped). One reader for every PDF that wears the tenant's letterhead (statements since SA-1078, purchase orders
 * since W-1477 S3a), so the two documents can never show a different business block.
 *
 * SA-738r (R-536): it also carries the tenant's zone, read by the one zone reader beside the letterhead read (never
 * off this row), so every footer's Generated stamp is in the tenant's zone.
 */
export async function loadPdfLetterhead(
  prisma: PrismaService,
  storage: Pick<StorageService, "download">,
  logger: Pick<Logger, "warn">,
): Promise<StatementTenantInfo | null> {
  const tenantId = prisma.getTenantId();
  if (!tenantId) return null;
  const [cfg, { zone: timeZone }] = await Promise.all([
    prisma.tenantConfig.findUnique({
      where: { tenantId },
      select: {
        businessName: true,
        addressLine1: true,
        addressLine2: true,
        city: true,
        state: true,
        zip: true,
        country: true,
        phone: true,
        website: true,
        customerEmail: true,
        primaryColor: true,
        logoKey: true,
      },
    }),
    resolveZone(prisma, { tenantId }),
  ]);
  if (!cfg) return null;
  const tenant: StatementTenantInfo = { ...cfg, timeZone };
  if (cfg.logoKey) {
    try {
      const buf = await storage.download(cfg.logoKey);
      const lower = cfg.logoKey.toLowerCase();
      const mime =
        lower.endsWith(".jpg") || lower.endsWith(".jpeg")
          ? "image/jpeg"
          : lower.endsWith(".svg")
            ? "image/svg+xml"
            : "image/png";
      tenant.logoDataUri = `data:${mime};base64,${buf.toString("base64")}`;
    } catch (err) {
      logger.warn(
        `Failed to load tenant logo ${cfg.logoKey}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  return tenant;
}
