import type { OrderItem } from "@/lib/api/orders";
import { alreadyBackText } from "./undelivered-copy";

const line = (name: string, over: Partial<OrderItem>) =>
  ({
    id: name,
    productId: name,
    product: { id: name, name },
    qty: 10,
    status: "CONFIRMED",
    releasedQty: null,
    ...over,
  }) as unknown as OrderItem;

describe("alreadyBackText (W-2853)", () => {
  it("is empty when nothing went back", () => {
    expect(alreadyBackText(undefined)).toBeNull();
    expect(alreadyBackText([line("Olive Oil", {})])).toBeNull();
    expect(
      alreadyBackText([line("Olive Oil", { status: "CANCELLED", releasedQty: 4 } as any)]),
    ).toBeNull();
  });

  it("names each product with its count, a boxed line in boxes and pieces", () => {
    expect(alreadyBackText([line("Olive Oil", { releasedQty: "4.000" })])).toBe(
      "4 Olive Oil weren't delivered and are already back in stock.",
    );
    expect(
      alreadyBackText([
        line("Olive Oil", { releasedQty: 4 }),
        line("Cups", { qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12, releasedQty: 16 } as any),
      ]),
    ).toMatch(/^4 Olive Oil and 1 .*4 .* Cups weren't delivered and are already back in stock\.$/);
  });
});
