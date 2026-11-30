import "reflect-metadata";
import { buildGlobalValidationPipe } from "../../common/global-validation-pipe";
import { CreateInvoiceDto } from "./create-invoice.dto";
import { CreatePartialInvoiceDto } from "./create-partial-invoice.dto";
import { UpdateInvoiceDto } from "./update-invoice.dto";
import { UpdateInvoiceTermsDto } from "./update-invoice-terms.dto";
import { DuplicateInvoiceDto } from "./duplicate-invoice.dto";

/**
 * W-1485 / SA-1308 PR-1 (T6, R3): an invoice's `lineGrouping` is frozen at create and only the server writes it, from the
 * business setting. No request body, on any invoice route that has a DTO, can carry it, and neither can a line carry its
 * own `productCategoryLabel`: the global pipe (whitelist + forbidNonWhitelisted) refuses both with a 400.
 */
const UUID = "11111111-1111-4111-8111-111111111111";
const pipe = buildGlobalValidationPipe();
const run = (metatype: any, body: unknown) =>
  pipe.transform(body, { type: "body", metatype, data: "" });

const line = { description: "Chips", qty: 5, unitPrice: 11 };
const BASES: Array<[string, any, Record<string, unknown>]> = [
  ["create", CreateInvoiceDto, { customerId: UUID, items: [line] }],
  ["update (PATCH)", UpdateInvoiceDto, { notes: "n" }],
  ["partial bill", CreatePartialInvoiceDto, { items: [{ orderItemId: UUID, qty: 1 }] }],
  ["terms", UpdateInvoiceTermsDto, { subject: "s" }],
  ["duplicate", DuplicateInvoiceDto, {}],
];

describe("lineGrouping / productCategoryLabel are never client-writable", () => {
  it.each(BASES)("%s: the control body is accepted", async (_n, dto, base) => {
    await expect(run(dto, base)).resolves.toBeDefined();
  });

  it.each(BASES)("%s: a body carrying lineGrouping is refused (400)", async (_n, dto, base) => {
    for (const value of ["category", null, "", "anything"]) {
      await expect(run(dto, { ...base, lineGrouping: value })).rejects.toMatchObject({
        status: 400,
      });
    }
  });

  it("create and PATCH: a line carrying its own productCategoryLabel is refused (400)", async () => {
    await expect(
      run(CreateInvoiceDto, {
        customerId: UUID,
        items: [{ ...line, productCategoryLabel: "Anything" }],
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      run(UpdateInvoiceDto, { items: [{ ...line, productCategoryLabel: "Anything" }] }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
