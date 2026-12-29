import { summarizeByProduct } from "@routeflow/pricing";
import type { PrismaService } from "../prisma/prisma.service";
import type { SystemConfigService } from "../system-config/system-config.service";
import { readInvoiceLayout } from "./invoice-layout";
import { LINE_NAME_PRODUCT_SELECT, safeParentName } from "./invoice-line-name";
import { invoiceLinesInOrder } from "./invoice-line-position";
import { productSearchWords } from "./invoice-list-query";
import { paperLineProduct } from "./paper-product-totals";

/** One product (or confirmed product line) of an invoice and its count: no money. */
export type SoldRow = { name: string; headline: string };

/** What the count, the shown order of the lines and the search read of a line. */
const SOLD_LINE_SELECT = {
  id: true,
  invoiceId: true,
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

/**
 * W-3656: "What was sold" of each invoice on a list page, in one read of the lines: the count of the invoice's own
 * page, in the order of its lines, the products a search was for first. An invoice whose product could not be read
 * has no entry; one with nothing to count has an empty one.
 */
export async function soldByInvoice(
  deps: { prisma: PrismaService; systemConfig: SystemConfigService },
  tenantId: string,
  invoiceIds: string[],
  search?: string,
): Promise<Map<string, SoldRow[]>> {
  if (!invoiceIds.length) return new Map();
  const [lines, { productLines }] = await Promise.all([
    deps.prisma.forTenant().invoiceItem.findMany({
      where: { tenantId, invoiceId: { in: invoiceIds } },
      select: SOLD_LINE_SELECT,
    }),
    readInvoiceLayout(deps.systemConfig),
  ]);
  const words = productSearchWords(search?.toLowerCase());
  const isSearched = ({ description, product }: (typeof lines)[number]) => {
    const text = [description, product?.name, product && safeParentName(product)].join("\n");
    return words.every((w) => text.toLowerCase().includes(w));
  };
  const byInvoice = new Map(invoiceIds.map((id) => [id, [] as typeof lines]));
  for (const line of lines) byInvoice.get(line.invoiceId)?.push(line);
  const sold = new Map<string, SoldRow[]>();
  for (const [id, own] of byInvoice) {
    if (own.some((line) => paperLineProduct(line) === undefined)) continue;
    const shown = invoiceLinesInOrder(own);
    if (words.length) shown.sort((a, b) => Number(isSearched(b)) - Number(isSearched(a)));
    const rows = summarizeByProduct(shown, paperLineProduct, productLines, { singles: true });
    sold.set(
      id,
      rows.map(({ name, headline }) => ({ name, headline })),
    );
  }
  return sold;
}
