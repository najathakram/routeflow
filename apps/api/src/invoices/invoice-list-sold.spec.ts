import { Test } from "@nestjs/testing";
import { ExecutionContext, INestApplication, ValidationPipe } from "@nestjs/common";
import request from "supertest";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InvoiceSoldController } from "./invoice-sold.controller";

/** W-3656: GET /invoices/sold: one read for the ids asked for, staff only, no other business's name. */
const POD = "Acme Pod 30K 5-CT";
const line = (
  invoiceId: string,
  description: string,
  qty: number,
  product: object | null = {},
) => ({
  ...{ id: `${invoiceId}-${description}`, invoiceId, description, qty, unitsPerBox: 1 },
  ...{ productId: product && description, systemKind: null, createdAt: null },
  product: product && {
    ...{ id: description, name: description, unit: "each", unitsPerBox: 1, tenantId: "t1" },
    ...{ variantName: null, parentProductId: null, parent: null, ...product },
  },
});
let app: INestApplication;
let user: object;
const findMany = jest.fn();
const productLines = [{ name: POD, products: [`${POD} - Mint`, `${POD} - Grape`] }];
beforeAll(async () => {
  const module = await Test.createTestingModule({
    controllers: [InvoiceSoldController],
    providers: [
      {
        provide: PrismaService,
        useValue: { forTenant: () => ({ invoice: { findMany } }), getTenantId: () => "t1" },
      },
      {
        provide: SystemConfigService,
        useValue: {
          getAll: async () => ({ "invoice.productLines": JSON.stringify(productLines) }),
        },
      },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate: (c: ExecutionContext) => !!(c.switchToHttp().getRequest().user = user),
    })
    .compile();
  app = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await listenOnLoopback(app);
});
afterAll(() => app.close());
beforeEach(() => {
  user = { sub: "u1", tenantId: "t1", role: "OPERATOR" };
  findMany.mockReset();
});

const ask = (query: object) => request(app.getHttpServer()).get("/invoices/sold").query(query);
/** What the route answers for invoices with these lines, as "id: name: count" texts. */
async function rows(lines: Array<ReturnType<typeof line>>, query: object = {}, ids = ["i1"]) {
  findMany.mockResolvedValue(
    ids.map((id) => ({
      id,
      items: lines
        .filter((l) => l.invoiceId === id)
        .map((l, position) => ({ ...l, position }))
        .reverse(),
    })),
  );
  const { body } = await ask({ ids: ids.join(","), ...query }).expect(200);
  return (body as Array<{ id: string; sold: { name: string; headline: string }[] }>).map((r) => [
    r.id,
    ...r.sold.map((s) => `${s.name}: ${s.headline}`),
  ]);
}
const sale = [
  line("i1", `${POD} - Mint`, 20),
  line("i1", `${POD} - Grape`, 5),
  line("i1", "Acme Bolt", 3),
  line("i1", "Delivery", 1, null),
];

describe("W-3656 what was sold on the invoices of a page", () => {
  it("each product and its count; a charge last; an invoice with no line has an empty list", async () => {
    expect(await rows(sale, {}, ["i1", "i2"])).toEqual([
      ["i1", `${POD}: 25 pcs`, "Acme Bolt: 3 pcs", "Other lines: 1 line"],
      ["i2"],
    ]);
  });

  it("20 invoices: one read, the invoices and their lines both held to the tenant", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `i${i}`);
    await rows(sale, {}, ids);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toEqual({ tenantId: "t1", id: { in: ids } });
    expect(findMany.mock.calls[0][0].select.items.where).toEqual({ tenantId: "t1" });
  });

  it.each([
    [100, 200],
    [101, 400],
  ])("%s ids: %s", async (count, status) => {
    findMany.mockResolvedValue([]);
    await ask({ ids: Array.from({ length: count }, (_, i) => `i${i}`).join(",") }).expect(status);
  });

  it.each(["CUSTOMER", "DRIVER"])("a %s is refused before any read", async (role) => {
    user = { sub: "u1", tenantId: "t1", role };
    await ask({ ids: "i1" }).expect(403);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("the products a search was for come first, every word on one line", async () => {
    const lines = [line("i1", "Acme Bolt", 3), line("i1", "Acme Tea Mint", 1), ...sale.slice(0, 2)];
    expect(await rows(lines, { search: "MINT pod" })).toEqual([
      ["i1", `${POD}: 25 pcs`, "Acme Bolt: 3 pcs", "Acme Tea Mint: 1 pc"],
    ]);
  });

  it("a flavor reads with its family; a family of another business is named nowhere", async () => {
    const flavor = (tenantId: string) => ({
      ...{ name: "Mint", variantName: "Mint", parentProductId: "f" },
      parent: { name: "Acme Shot", tenantId },
    });
    expect(await rows([line("i1", "Mint", 2, flavor("t1"))])).toEqual([
      ["i1", "Acme Shot - Mint: 2 pcs"],
    ]);
    expect(await rows([line("i1", "Mint", 2, flavor("t2"))])).toEqual([["i1", "Mint: 2 pcs"]]);
  });

  it("a product renamed since, a line typed over: one line reads as on the invoice; two read the product", async () => {
    const zero = { id: "p1", name: "Acme Zero" };
    const cola = line("i1", "Acme Cola", 2, zero);
    const lines = [cola, line("i1", "Printed for Acme Deli", 4, { name: "Acme Bag" })];
    expect(await rows(lines, { search: "cola" })).toEqual([
      ["i1", "Acme Cola: 2 pcs", "Printed for Acme Deli: 4 pcs"],
    ]);
    expect(await rows([cola, cola])).toEqual([["i1", "Acme Zero: 4 pcs"]]);
  });

  it("a product that couldn't be read: no answer for that invoice only", async () => {
    const lines = [...sale, line("i2", "Acme Nut", 1, { name: null }), line("i2", "Acme Bolt", 1)];
    expect((await rows(lines, {}, ["i1", "i2"])).map(([id]) => id)).toEqual(["i1"]);
  });
});
