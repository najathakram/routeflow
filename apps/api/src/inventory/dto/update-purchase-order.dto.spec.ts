import { ValidationPipe } from "@nestjs/common";
import { PO_LINE_NOTE_MAX, UpdatePurchaseOrderDto } from "./update-purchase-order.dto";

/** W-1484: `lineNotes` is the only writer of a line note; `items[].note` must stay a 400 (whitelist + forbidNonWhitelisted, as the global pipe). */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const check = (body: unknown) =>
  pipe.transform(body, { type: "body", metatype: UpdatePurchaseOrderDto });

const ID = "7d6c1c0e-2b0f-4c55-9d0e-5f3a1c2b4d6e";

describe("UpdatePurchaseOrderDto.lineNotes (W-1484)", () => {
  it("the API literal limit equals the shared PO_LINE_NOTE_MAX", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    expect(PO_LINE_NOTE_MAX).toBe(require("@routeflow/types").PO_LINE_NOTE_MAX);
  });

  it("accepts 500 characters and refuses 501", async () => {
    await expect(check({ lineNotes: [{ id: ID, note: "a".repeat(500) }] })).resolves.toBeDefined();
    await expect(check({ lineNotes: [{ id: ID, note: "a".repeat(501) }] })).rejects.toThrow();
  });

  it("accepts a null note (clears it) and refuses a non-uuid id", async () => {
    await expect(check({ lineNotes: [{ id: ID, note: null }] })).resolves.toBeDefined();
    await expect(check({ lineNotes: [{ id: "nope", note: "x" }] })).rejects.toThrow();
  });

  it("refuses more than 200 notes", async () => {
    const many = Array.from({ length: 201 }, () => ({ id: ID, note: "x" }));
    await expect(check({ lineNotes: many })).rejects.toThrow();
  });

  it("a note key inside items is refused", async () => {
    await expect(
      check({ items: [{ productId: ID, qtyOrdered: 1, unitCost: 1, note: "x" }] }),
    ).rejects.toThrow();
  });
});

it("W-3632: a case line may say its pack was stated; only true or false", async () => {
  const line = { productId: ID, packSize: 24, caseCost: 1209.6, cases: 0, loosePieces: 10 };
  const sent = (packStated: unknown) => check({ items: [{ ...line, packStated }] });
  await expect(sent(true)).resolves.toMatchObject({ items: [{ ...line, packStated: true }] });
  await expect(sent("yes")).rejects.toThrow();
});
