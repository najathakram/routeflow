import { UserRole } from "@prisma/client";
import { InlineReturnsService } from "./inline-returns.service";

/** W-3184: the save's own answer says where the credit went; nobody is told more than they may read. */
const row = {
  id: "r1",
  orderId: "sale",
  creditNoteId: "cn1",
  items: [{ sourceOrderId: "sale" }],
};
const use = (invoiceNumber: string, orderId: string, amount = 6) => ({
  amount,
  invoice: { invoiceNumber, orderId },
});

function build(holds = false, mode = "shadow") {
  const db = {
    creditNote: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ amount: "20.00", amountUsed: "12.00", status: "ISSUED" }),
    },
    invoicePayment: {
      findMany: jest.fn().mockResolvedValue([use("INV-1", "sale"), use("INV-9", "sale")]),
    },
    invoice: { count: jest.fn().mockResolvedValue(1) },
  };
  const service = new (InlineReturnsService as any)(
    { forTenant: () => db },
    ...Array(7).fill(null),
    { hasAny: jest.fn().mockResolvedValue(holds), mode: () => mode },
  ) as InlineReturnsService;
  jest.spyOn(service as any, "captureCore").mockResolvedValue(row);
  return { db, service };
}
const save = async (service: InlineReturnsService, role: UserRole) =>
  (await service.capture({} as any, { sub: "u", role } as any)).creditLine;

it("an admin reads the invoice numbers, part off invoices and part left", async () => {
  expect(await save(build().service, UserRole.TENANT_ADMIN)).toEqual({
    used: 12,
    left: 8,
    on: ["INV-1", "INV-9"],
  });
});

it("staff with finance access read the numbers; without it, only the split", async () => {
  expect((await save(build(true).service, UserRole.OPERATOR)).on).toEqual(["INV-1", "INV-9"]);
  const { db, service } = build(false);
  expect(await save(service, UserRole.OPERATOR)).toEqual({
    used: 12,
    left: 8,
    on: ["invoices of this order"], // INV-1 and INV-9 both took a part
  });
  db.invoicePayment.findMany.mockResolvedValue([use("INV-1", "sale"), use("INV-1", "sale")]);
  expect((await save(service, UserRole.OPERATOR)).on).toEqual(["this order's invoice"]);
  db.invoice.count.mockResolvedValue(2);
  expect((await save(service, UserRole.OPERATOR)).on).toEqual(["an invoice of this order"]);
});

it("no split when part was paid out", async () => {
  const paidOut = build();
  paidOut.db.invoicePayment.findMany.mockResolvedValue([use("INV-1", "sale", 2)]);
  expect(await save(paidOut.service, UserRole.TENANT_ADMIN)).toBeUndefined();
});

it.each([
  ["all of it", [use("INV-9", "other", 12)]],
  ["a part", [use("INV-1", "sale"), use("INV-9", "other")]],
])(
  "%s went to another order: no name without finance, and no total once that read is refused",
  async (_, uses) => {
    const { db, service } = build(false);
    db.invoicePayment.findMany.mockResolvedValue(uses);
    // the form reads "$12.00 came off invoices. $8.00 given as store credit."
    expect(await save(service, UserRole.OPERATOR)).toEqual({ used: 12, left: 8, on: [] });
    const refused = build(false, "live");
    refused.db.invoicePayment.findMany.mockResolvedValue(uses);
    expect(await save(refused.service, UserRole.OPERATOR)).toBeUndefined();
    expect((await save(refused.service, UserRole.TENANT_ADMIN)).on).toContain("INV-9");
  },
);

it("a driver gets no line", async () => {
  expect(await save(build().service, UserRole.DRIVER)).toBeUndefined();
});

it("a failed read keeps the saved answer, with no line", async () => {
  const { db, service } = build();
  db.invoicePayment.findMany.mockRejectedValue(new Error("down"));
  expect(await service.capture({} as any, { sub: "u", role: "TENANT_ADMIN" } as any)).toEqual(row);
});

it("a voided memo gets no line", async () => {
  const { db, service } = build();
  db.creditNote.findUnique.mockResolvedValue({ amount: "20", amountUsed: "0", status: "VOID" });
  expect(await save(service, UserRole.TENANT_ADMIN)).toBeUndefined();
});
