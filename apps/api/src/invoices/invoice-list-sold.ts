import { summarizeByProduct, type FamilyRow } from "@routeflow/pricing";
import { requireTenantContext } from "../common/require-tenant-context";
import { PACKING_SLIP_INVOICE_LINE_SELECT } from "../orders/packing-slip-data";
import type { PrismaService } from "../prisma/prisma.service";
import type { SystemConfigService } from "../system-config/system-config.service";
import { readInvoiceLayout } from "./invoice-layout";
import { displayLineDescription, safeParentName } from "./invoice-line-name";
import { invoiceLinesInOrder } from "./invoice-line-position";
import { productSearchWords } from "./invoice-list-query";
import { paperLineProduct } from "./paper-product-totals";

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
      select: {
        id: true,
        items: { where: { tenantId }, select: PACKING_SLIP_INVOICE_LINE_SELECT },
      },
    }),
    readInvoiceLayout(systemConfig),
  ]);
  const words = productSearchWords(search?.toLowerCase());
  const isSearched = ({ description, product }: (typeof invoices)[number]["items"][number]) => {
    const text = [description, product?.name, product && safeParentName(product)].join("\n");
    return words.every((w) => text.toLowerCase().includes(w));
  };
  // a row of one line reads as that line does on the invoice, also when the product was renamed since
  const read = (line: (typeof invoices)[number]["items"][number]) => {
    const p = paperLineProduct(line);
    return (
      p && { ...p, fullName: displayLineDescription(line.description, line.product) || p.fullName }
    );
  };
  return invoices
    .filter(({ items }) => items.every((line) => paperLineProduct(line) !== undefined))
    .map(({ id, items }) => {
      const lines = invoiceLinesInOrder(items);
      if (words.length) lines.sort((a, b) => Number(isSearched(b)) - Number(isSearched(a)));
      const rows = summarizeByProduct(lines, read, productLines, { singles: true });
      return { id, sold: rows.map(({ name, headline }) => ({ name, headline })) };
    });
}
