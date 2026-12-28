import * as fs from "fs";
import * as path from "path";

/**
 * W-2424 census: a line of an order, return, route stop or buyer order reads "<Family> - <Variant>" through the
 * one rule (`orderLineName` / `displayProductName`), never `product.name`. Each listed file may read a bare product
 * name only as counted in `allowedBare` (with its reason); one more still fails. A new line surface joins LINES
 * in its own PR.
 */
const WEB = path.resolve(__dirname, "..");
const RULE = /from "@\/lib\/product-display"|from "\.\/product-display"/;

const LINES: Record<string, { allowedBare: number; why?: string }> = {
  "app/(dashboard)/invoices/new/_components/ExistingOrderInvoiceFlow.tsx": { allowedBare: 0 },
  "app/(dashboard)/credit-notes/_components/CreditMemoForm.tsx": { allowedBare: 0 },
  "app/(dashboard)/orders/_components/CounterReceiptActions.tsx": { allowedBare: 0 },
  "app/(dashboard)/routes/[id]/dispatch/_components/RequiredStopCard.tsx": { allowedBare: 0 },
  "app/(dashboard)/routes/my-runs/StopSheet.tsx": { allowedBare: 0 },
  "app/(dashboard)/routes/templates/[id]/page.tsx": { allowedBare: 0 },
  "app/(dashboard)/returns/[id]/page.tsx": { allowedBare: 0 },
  "app/(dashboard)/returns/page.tsx": { allowedBare: 0 },
  "app/(dashboard)/returns/_components/InlineReturnSection.tsx": { allowedBare: 0 },
  // 2: a doc comment, and the catalogue product the suggestions tile shows (a catalogue row is not an order line)
  "app/buyer/portal/[seller]/orders/[id]/page.tsx": { allowedBare: 2 },
  "app/buyer/portal/[seller]/templates/page.tsx": { allowedBare: 0 },
  "app/(dashboard)/returns/_components/UndoReturnSheet.tsx": { allowedBare: 0 },
  "app/(dashboard)/orders/[id]/_components/DeliveredLineRefusal.tsx": { allowedBare: 0 },
  "app/(dashboard)/invoices/[id]/InvoiceReturns.tsx": { allowedBare: 0 },
  "lib/buyer-order-again.ts": { allowedBare: 0 },
  "lib/buyer-reorder-review.ts": { allowedBare: 0 },
};

const BARE_PRODUCT_NAME = /\bproduct\??\.name\b/g;

function bare(source: string): number {
  return (source.match(BARE_PRODUCT_NAME) ?? []).length;
}

describe("W-2424 line family-name census", () => {
  it.each(Object.keys(LINES))("%s imports the one rule", (file) => {
    expect(fs.readFileSync(path.join(WEB, file), "utf8")).toMatch(RULE);
  });

  it.each(Object.keys(LINES))("%s reads no bare product name", (file) => {
    const src = fs.readFileSync(path.join(WEB, file), "utf8");
    expect(bare(src)).toBe(LINES[file].allowedBare);
  });

  it("the detector catches a planted bare name", () => {
    expect(bare("const n = li.product?.name ?? 'Item';")).toBe(1);
    expect(bare("const n = item.product.name;")).toBe(1);
    expect(bare("const n = orderLineName(li);")).toBe(0);
  });
});
