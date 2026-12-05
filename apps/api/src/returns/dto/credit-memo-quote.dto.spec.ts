import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { CaptureInlineReturnDto } from "./capture-inline-return.dto";
import { CreditMemoController } from "../credit-memo.controller";
import { CreditMemoQuoteDto, QuoteInlineReturnDto } from "./quote-inline-return.dto";

const itemsErrors = async (cls: any, body: object) =>
  (await validate(plainToInstance(cls, body) as object)).filter((e) => e.property === "items");

describe("B1660 PR-3a (SA 02:12Z): only the memo route's quote may carry no items", () => {
  const empty = { customerId: "c1", items: [] };

  it("CreditMemoQuoteDto accepts items [] (the form asks for carryingOrderId before a line exists)", async () => {
    expect(await itemsErrors(CreditMemoQuoteDto, empty)).toEqual([]);
  });

  it("the gated quote body still refuses items [] (min 1), so /returns/inline/quote still 400s", async () => {
    const errors = await itemsErrors(QuoteInlineReturnDto, empty);
    expect(errors).toHaveLength(1);
    expect(Object.keys(errors[0].constraints ?? {})).toContain("arrayMinSize");
  });

  it("the capture body keeps its min 1", async () => {
    const errors = await itemsErrors(CaptureInlineReturnDto, {
      customerId: "c1",
      orderId: "o1",
      returnKey: "k1",
      resolution: "STORE_CREDIT",
      items: [],
    });
    expect(Object.keys(errors[0]?.constraints ?? {})).toContain("arrayMinSize");
  });

  it("CreditMemoQuoteDto still validates each item it is given and keeps the other fields", async () => {
    const bad = await validate(
      plainToInstance(CreditMemoQuoteDto, {
        customerId: "c1",
        items: [{ productId: "p1", boxes: -1, pieces: 0 }],
      }) as object,
    );
    expect(bad.some((e) => e.property === "items")).toBe(true);
    const noCustomer = await validate(plainToInstance(CreditMemoQuoteDto, { items: [] }) as object);
    expect(noCustomer.some((e) => e.property === "customerId")).toBe(true);
  });

  it("the memo route's quote takes CreditMemoQuoteDto: swapping it back to the gated body would make the form's empty quote a 400", () => {
    const params = Reflect.getMetadata(
      "design:paramtypes",
      CreditMemoController.prototype,
      "quote",
    );
    expect(params[0]).toBe(CreditMemoQuoteDto);
  });
});
