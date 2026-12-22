import "reflect-metadata";
import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { CreateSaleDto } from "./create-sale.dto";

/**
 * B1224: "New sale" (POST /orders/sell) was refused with 400 "property idempotencyKey should not
 * exist" even though the web never sends it. The api compiles to ES2023 (define semantics), so an
 * undecorated `idempotencyKey?: string;` is emitted as an OWN `undefined` property on every
 * class-transformer instance, and the global whitelist + forbidNonWhitelisted pipe rejects it.
 *
 * The pipe below is the SAME as apps/api/src/main.ts.
 */
const pipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true });
const meta = { type: "body" as const, metatype: CreateSaleDto };

const validBody = () => ({
  customerId: "5f0c8f0e-6a1b-4a5e-9d0e-2b6f1c7e9a11",
  items: [{ productId: "prod-acme-1", qty: 2 }],
  deliveredNow: true,
});

describe("CreateSaleDto through the global ValidationPipe (B1224)", () => {
  it("accepts a valid New-sale body that carries no idempotencyKey", async () => {
    const out = await pipe.transform(validBody(), meta);
    expect(out).toBeInstanceOf(CreateSaleDto);
    expect(out.customerId).toBe(validBody().customerId);
  });

  it("emits no own idempotencyKey property on a transformed instance", async () => {
    const out = await pipe.transform(validBody(), meta);
    expect(Object.prototype.hasOwnProperty.call(out, "idempotencyKey")).toBe(false);
  });

  it("still refuses a client-sent idempotencyKey (internal field, never from a body)", async () => {
    const err = await pipe
      .transform({ ...validBody(), idempotencyKey: "client-chosen" }, meta)
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify((err as BadRequestException).getResponse())).toContain(
      "property idempotencyKey should not exist",
    );
  });
});

/** R-2543 rule 2: paymentTermsLabel takes only a label termDays reads (the allow-list `IsPaymentTerm`, one validator). */
describe("CreateSaleDto.paymentTermsLabel (R-2543)", () => {
  const refusal = (label: unknown) =>
    pipe
      .transform({ ...validBody(), paymentTermsLabel: label }, meta)
      .then(() => null)
      .catch((e) => e);

  it.each(["Due on Receipt", "Net 7", "Net 15", "Net 30", "Net 45", "Net 60", "Net 90", "Net 21"])(
    "accepts %p (a preset or a custom Net N)",
    async (label) => {
      const out = await pipe.transform({ ...validBody(), paymentTermsLabel: label }, meta);
      expect(out.paymentTermsLabel).toBe(label);
    },
  );

  it("accepts a body with no label (the tenant default applies)", async () => {
    const out = await pipe.transform(validBody(), meta);
    expect(out.paymentTermsLabel).toBeUndefined();
  });

  it.each(["Due on receipt", "Net 0", "NET 7", "Net 366", "Net 30 days", " Net 30", "", "COD"])(
    "refuses %p with a 400 naming paymentTermsLabel",
    async (label) => {
      const err = await refusal(label);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(JSON.stringify((err as BadRequestException).getResponse())).toContain(
        "paymentTermsLabel must be one of",
      );
    },
  );
});

/** W-2540 PR-E1a: Reference / PO and Subject ride the sale body, same names and validators as CreateInvoiceDto. */
describe("CreateSaleDto.referenceNumber and subject (W-2540)", () => {
  it("accepts referenceNumber and subject", async () => {
    const out = await pipe.transform(
      { ...validBody(), referenceNumber: "PO-1234", subject: "Spring restock" },
      meta,
    );
    expect(out.referenceNumber).toBe("PO-1234");
    expect(out.subject).toBe("Spring restock");
  });

  it("accepts a body with neither (an older client behaves as before)", async () => {
    const out = await pipe.transform(validBody(), meta);
    expect(out.referenceNumber).toBeUndefined();
    expect(out.subject).toBeUndefined();
  });

  it.each(["referenceNumber", "subject"])("refuses a non-string %s", async (key) => {
    const err = await pipe
      .transform({ ...validBody(), [key]: 42 }, meta)
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify((err as BadRequestException).getResponse())).toContain(
      `${key} must be a string`,
    );
  });
});
