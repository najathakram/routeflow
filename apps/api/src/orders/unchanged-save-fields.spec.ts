/**
 * W-3187: the allow list of the unchanged-save rule. A save may be thrown away only when every field it carries is on
 * an allow list; a field added to the DTO later is on neither list and turns this red.
 */
import "reflect-metadata";
import { getMetadataStorage } from "class-validator";
import { UpdateOrderItemsDto } from "./dto/update-order-items.dto";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { defaultMetadataStorage } = require("class-transformer/cjs/storage");

/** Allowed: lines, and what only steers the save. */
const SAVE_ALLOWED =
  "items replaceAll namesLines expectedRevisionNumber ackSentRevert warningHash".split(" ");
const SAVE_TODAY =
  "orderNotes shippingFee appliedCreditNotes inlineReturn invoiceUpdate restrictionOverrides".split(
    " ",
  );
/** Allowed per line: what the before/after comparison sees. */
const LINE_ALLOWED =
  "id orderItemId productId substituteProductId name qty boxes pieces unitPrice unitLabel overrideReason notes action".split(
    " ",
  );
const LINE_TODAY =
  "itemNote substitution deliveredTo customerHas deliveredReason correctDelivered billOnly".split(
    " ",
  );

const fieldsOf = (dto: new () => object): string[] =>
  [
    ...new Set(
      getMetadataStorage()
        .getTargetValidationMetadatas(dto, "", false, false)
        .map((m) => m.propertyName),
    ),
  ].sort();

describe("W-3187: every DTO field is on exactly one list", () => {
  it("the save's fields", () => {
    expect([...SAVE_ALLOWED, ...SAVE_TODAY].sort()).toEqual(fieldsOf(UpdateOrderItemsDto));
  });

  it("a line's fields", () => {
    const line = defaultMetadataStorage
      .findTypeMetadata(UpdateOrderItemsDto, "items")
      .typeFunction();
    expect([...LINE_ALLOWED, ...LINE_TODAY].sort()).toEqual(fieldsOf(line));
  });
});
