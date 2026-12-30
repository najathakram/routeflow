import { summarizeByProduct, type FamilyRow } from "@routeflow/pricing";
import { requireTenantContext } from "../common/require-tenant-context";
import type { PrismaService } from "../prisma/prisma.service";
import type { SystemConfigService } from "../system-config/system-config.service";
import { readInvoiceLayout } from "./invoice-layout";
import { LINE_NAME_PRODUCT_SELECT, safeParentName } from "./invoice-line-name";
import { invoiceLinesInOrder } from "./invoice-line-position";
import { productSearchWords } from "./invoice-list-query";
import { paperLineProduct } from "./paper-product-totals";

/** What the count, the shown order of the lines and the search read of a line. */
const SOLD_LINE_SELECT = {
  id: true,
  productId: true,
  description: true,
  position: true,
  createdAt: true,
  systemKind: true,
  qty: true,
  boxes: true,
  pieces: true,
  unitsPerBox: true,
  unitLabel: true,
  packLabel: true,
  baseLabel: true,
  product: { select: { id: true, unit: true, unitsPerBox: true, ...LINE_NAME_PRODUCT_SELECT } },
} as const;

/** One invoice's products (or confirmed product lines) and their counts: no money. */
export type InvoiceSold = { id: string; sold: Pick<FamilyRow, "name" | "headline">[] };

/**
 * W-3656: the count of the invoice's own page, in the order of its lines, the products a search was for first. Left
 * out: another business's invoice, and one with a product that could not be read.
 */
export async function soldByInvoice(
  prisma: PrismaService,
  systemConfig: SystemConfigService,
  ids: string[],
  search?: string,
): Promise<InvoiceSold[]> {
  const tenantId = requireTenantContext(prisma);
  const [invoices, { productLines }] = await Promise.all([
    prisma.forTenant().invoice.findMany({
      where: { tenantId, id: { in: ids } },
      select: { id: true, items: { where: { tenantId }, select: SOLD_LINE_SELECT } },
    }),
    readInvoiceLayout(systemConfig),
  ]);
  const words = productSearchWords(search?.toLowerCase());
  const isSearched = ({ description, product }: (typeof invoices)[number]["items"][number]) => {
    const text = [description, product?.name, product && safeParentName(product)].join("\n");
    return words.every((w) => text.toLowerCase().includes(w));
  };
  return invoices
    .filter(({ items }) => items.every((line) => paperLineProduct(line) !== undefined))
    .map(({ id, items }) => {
      const lines = invoiceLinesInOrder(items);
      if (words.length) lines.sort((a, b) => Number(isSearched(b)) - Number(isSearched(a)));
      const rows = summarizeByProduct(lines, paperLineProduct, productLines, { singles: true });
      return { id, sold: rows.map(({ name, headline }) => ({ name, headline })) };
    });
}
