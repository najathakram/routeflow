import { BadRequestException } from "@nestjs/common";
import { MovementType, Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { STOCK_TX_OPTIONS } from "../common/product-locks";
import { retryStockTx } from "../common/tx-retry";
import { applyStockMovements, type LockedStock } from "../inventory/stock-movements";
import {
  assertBarcodeAvailable,
  lockBarcodeCodes,
  mapBarcodeUniqueViolation,
  syncProductBarcodesFromLegacy,
} from "../products/product-catalog-sync";
import { claimCodes, codeClaims } from "../products/product-code-release";
import { productNameViolation } from "../common/text-cell-guards";
import { parseImportNumber } from "./parse-import-number";

/** What the inventory import needs from ImportService: the tenant Prisma client and its CSV and row-error helpers. */
export interface InventoryImportDeps {
  prisma: PrismaService;
  parseCsv: (buffer: Buffer) => any[];
  pushRowError: (errors: string[], label: string, e: unknown) => void;
}

/**
 * Import stock levels from Zoho Stock Summary Report CSV.
 * Columns: Item Name, SKU, Opening Stock, Quantity In, Quantity Out, Closing Stock
 *
 * For each row:
 *  - Find product by barcode (SKU) or name
 *  - Create product if not found (using Closing Stock as initial stock)
 *  - Update currentStock to Closing Stock value
 */
export async function importInventory(
  deps: InventoryImportDeps,
  buffer: Buffer,
  userId: string,
): Promise<{ updated: number; created: number; skipped: number; errors: string[] }> {
  const rows = deps.parseCsv(buffer);
  let updated = 0,
    created = 0,
    skipped = 0;
  const errors: string[] = [];

  for (const row of rows) {
    const name = (row["Item Name"] || "").trim();
    if (!name) {
      skipped++;
      continue;
    }

    // Skip summary/header rows (e.g. "Purchase Invoice" with comma-formatted numbers)
    const rawSku = (row["SKU"] || "").trim();
    // If SKU contains commas it's a formatted number (not a real barcode) — skip
    if (rawSku.includes(",")) {
      skipped++;
      continue;
    }

    // Parse closing stock — handle comma-formatted values like "2,100.00"
    const closingStock = parseImportNumber(row["Closing Stock"] || "0");
    if (isNaN(closingStock)) {
      skipped++;
      continue;
    }

    // Detect summary rows: names like "Purchase Invoice" with no barcode and big stock numbers
    const lowerName = name.toLowerCase();
    if (
      !rawSku &&
      (lowerName.includes("invoice") ||
        lowerName.includes("purchase") ||
        lowerName.includes("account"))
    ) {
      skipped++;
      continue;
    }

    try {
      // Try to find existing product by barcode first, then by name
      let product = rawSku
        ? await deps.prisma
            .forTenant()
            .product.findFirst({ where: { OR: [{ barcode: rawSku }, { sku: rawSku }] } })
        : null;

      if (!product) {
        product = await deps.prisma.forTenant().product.findFirst({
          where: { name: { equals: name, mode: "insensitive" } },
        });
      }

      if (product) {
        // B568: the counter move and its ADJUSTMENT row are ONE stock transaction, taken under the Product row
        // lock, from the LOCKED stock (a sale that committed after the pre-read above must survive: the delta is
        // `closing - locked`, written as an increment). A movement failure rolls the counter back with it.
        // Positive deltas still open no StockLot (unchanged; filed as a follow-up).
        const productId = product.id;
        const syncTenantId = deps.prisma.getTenantId();
        await retryStockTx("import.importInventory", () =>
          deps.prisma.tenantTransaction(async (tx: any) => {
            // SA-927: lock, locked read and the ADJUSTMENT row are the one writer's job. The delta is
            // `closing - locked` (computed from the locked counter, so a sale that committed after
            // the pre-read above survives); a zero delta writes nothing. A movement failure rolls the
            // counter back with it. Positive deltas still open no StockLot (unchanged).
            await applyStockMovements(
              tx,
              syncTenantId as string,
              (lockedRows) => [
                {
                  productId,
                  type: MovementType.ADJUSTMENT,
                  quantity: new Prisma.Decimal(closingStock).minus(
                    (lockedRows.get(productId) as LockedStock).currentStock,
                  ),
                  average: "keep",
                  notes: "Zoho stock sync",
                  performedById: userId,
                },
              ],
              { productIds: [productId] },
            );
          }, STOCK_TX_OPTIONS),
        );
        updated++;
      } else {
        // B964-2: a NEW product's name is written here; a formula-led one rejects THIS row (a matched existing product
        // only has its stock updated above, so a legacy name never blocks a sync).
        const nameViolation = productNameViolation({ name });
        if (nameViolation) {
          skipped++;
          errors.push(`${name}: ${nameViolation}`);
          continue;
        }
        // Create new product with this stock level. B562 follow-up: writing
        // the opening balance straight onto currentStock with no
        // StockMovement would permanently "gap" this product's ledger —
        // inventory.service.ts's replayProduct has no record of where the
        // stock came from, so it would refuse EVERY future backdated
        // purchase/adjustment on it. Model the opening stock as a PURCHASE
        // movement instead (like a real recordPurchase would), atomically
        // with the product create, so the replay treats it as a legitimate
        // baseline rather than a gap. No cost column exists in this CSV, so
        // the movement carries no unitCost — it fixes the quantity gap only.
        const tenantIdForZoho = deps.prisma.getTenantId();
        if (!tenantIdForZoho) throw new BadRequestException("No tenant context");
        const zohoBarcode = rawSku || null;
        await deps.prisma.tenantTransaction(async (tx: any) => {
          // #2717 M1 (SA-572b Q4/Q6): lock+check BEFORE the create, same pattern as
          // products.service.ts create().
          if (zohoBarcode) {
            await lockBarcodeCodes(tx, tenantIdForZoho, [zohoBarcode]);
            // SA-603a: lock -> claim -> check -> create. A code an INACTIVE product still holds is released here
            // (audited); an ACTIVE holder is a 409. (barcode and sku are the same code on this path.)
            await claimCodes(tx, {
              tenantId: tenantIdForZoho,
              productId: null,
              actorId: null,
              codes: codeClaims({ barcode: zohoBarcode, sku: zohoBarcode }, null),
            });
            await assertBarcodeAvailable(tx, {
              tenantId: tenantIdForZoho,
              productId: null,
              code: zohoBarcode,
            });
          }
          let createdProduct: { id: string };
          try {
            createdProduct = await tx.product.create({
              data: {
                name,
                barcode: zohoBarcode,
                sku: rawSku || null,
                // currentStock keeps its default 0; the helper books the opening row (SA-927).
                pricePerUnit: 0,
                unit: "unit",
                isActive: true,
              },
            });
          } catch (e) {
            mapBarcodeUniqueViolation(e, zohoBarcode ?? "");
          }
          if (closingStock !== 0) {
            // SA-927a: the opening PURCHASE row goes through the one writer, which stamps
            // stockAfter = closingStock. No unitCost and "keep" average, so avgCostAfter / unitCost /
            // Product.averageCost stay NULL (this CSV has no cost column).
            await applyStockMovements(
              tx,
              tenantIdForZoho,
              [
                {
                  productId: createdProduct.id,
                  type: MovementType.PURCHASE,
                  quantity: closingStock,
                  average: "keep",
                  notes: "Opening stock (Zoho import)",
                  performedById: userId,
                },
              ],
              { productIds: [createdProduct.id] },
            );
          }
          await syncProductBarcodesFromLegacy(tx, {
            tenantId: tenantIdForZoho,
            productId: createdProduct.id,
            barcode: zohoBarcode,
            unitsPerBox: null,
          });
        });
        created++;
      }
    } catch (e: any) {
      deps.pushRowError(errors, name, e);
      skipped++;
    }
  }

  return { updated, created, skipped, errors };
}
