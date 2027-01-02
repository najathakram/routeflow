import { FulfillPath, OrderStatus } from "@prisma/client";
import { Logger, NotFoundException } from "@nestjs/common";
import { PackingSlipService } from "./packing-slip.service";
import { policyEntry } from "../policy/policy-registry";

jest.mock("@react-pdf/renderer", () => ({
  renderToBuffer: jest.fn(async () => Buffer.from("pdf")),
}));

const full = (id: string, over: any = {}) => ({
  id,
  orderNumber: `N-${id}`,
  status: OrderStatus.CONFIRMED,
  fulfillPath: FulfillPath.SHIP,
  shippingCarrier: null,
  shippingTrackingNumber: null,
  customer: { businessName: "B", contactName: "C", addresses: [] },
  lineItems: [],
  ...over,
});

function build(rows: any[], tenantId: string | null = "t1", mode?: string) {
  const findMany = jest.fn(async ({ where }: any) =>
    rows.filter((r) => where.id.in.includes(r.id)),
  );
  const prisma = {
    forTenant: () => ({
      order: { findMany },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
    }), // W-3910: never moved
    getTenantId: () => tenantId,
    tenantConfig: { findUnique: jest.fn(async () => ({ businessName: "Seller" })) },
  } as any;
  const storage = {
    upload: jest.fn(async () => "k"),
    presignedUrl: jest.fn(async (k: string) => `https://signed/${k}`),
  } as any;
  const policies = mode ? ({ resolve: jest.fn(async () => mode) } as any) : undefined;
  return { svc: new PackingSlipService(prisma, storage, policies), storage, findMany };
}

describe("PackingSlipService.generate", () => {
  // SA-1067 C-7 / C-8: lines made in one write share a createdAt, so the slip reads position first (null last on ASC).
  it("C-7: reads the lines by position, then createdAt, then id", async () => {
    const { svc, findMany } = build([full("a")]);
    await svc.generate(["a"]);
    const arg = findMany.mock.calls[0][0];
    const lines = (arg.select ?? arg.include).lineItems;
    expect(lines.orderBy).toEqual([{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }]);
  });

  it("includes SHIP orders in request order, skips non-SHIP / cancelled / foreign with outcomes", async () => {
    const { svc, storage } = build(
      [
        full("a"),
        full("r", { fulfillPath: FulfillPath.ROUTE }),
        full("x", { status: OrderStatus.CANCELLED }),
      ],
      "t1",
      "ship_only",
    );
    const res = await svc.generate(["a", "r", "x", "foreign"]);
    expect(res.included).toEqual(["a"]);
    expect(res.skipped).toEqual([
      { orderId: "r", outcome: "NOT_CARRIER_ORDER" },
      { orderId: "x", outcome: "NOT_CONFIRMED" },
      { orderId: "foreign", outcome: "NOT_FOUND" },
    ]);
    expect(storage.upload).toHaveBeenCalledTimes(1);
    const [key, , type] = storage.upload.mock.calls[0];
    expect(key).toMatch(/^packing-slips\/t1\/[0-9a-f-]{36}\.pdf$/);
    expect(type).toBe("application/pdf");
    expect(res.url).toBe(`https://signed/${key}`);
  });

  it("nothing includable -> url null and no upload", async () => {
    const { svc, storage } = build([]);
    const res = await svc.generate(["nope"]);
    expect(res).toEqual({
      url: null,
      included: [],
      skipped: [{ orderId: "nope", outcome: "NOT_FOUND" }],
    });
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it("reads through prisma.forTenant()", async () => {
    const { svc, findMany } = build([full("a")]);
    await svc.generate(["a"]);
    expect(findMany).toHaveBeenCalled();
  });

  it("throws (never writes under a literal 'none' prefix) when the tenant id is missing", async () => {
    const { svc, storage } = build([full("a")], null);
    await expect(svc.generate(["a"])).rejects.toThrow(/tenant/i);
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it("reads the customer's addresses with addressType and without a take:1 cut", async () => {
    const { svc, findMany } = build([full("a")]);
    await svc.generate(["a"]);
    const addr = findMany.mock.calls[0][0].select.customer.select.addresses;
    expect(addr.select.addressType).toBe(true);
    expect(addr.take).toBeUndefined();
  });
});

// IF-6a: slips from invoices. Read-only under any shape; a foreign invoice is a 404 with nothing stored.
describe("PackingSlipService.generate with invoiceIds (IF-6a)", () => {
  const inv = (id: string, over: any = {}) => ({
    id,
    invoiceNumber: `INV-${id}`,
    status: "SENT",
    shippingCarrier: null,
    shippingTrackingNumber: null,
    customer: { businessName: "B", contactName: "C", addresses: [] },
    order: null,
    items: [
      {
        description: "Widget",
        qty: 4,
        boxes: null,
        pieces: null,
        unitLabel: null,
        systemKind: null,
        product: null,
      },
    ],
    ...over,
  });

  function buildTrapped(
    orders: any[],
    invoices: any[],
    allPaths: boolean | "registry-default" = false,
  ) {
    const writes: string[] = [];
    const reader = (rows: any[]) =>
      jest.fn(async ({ where }: any) => rows.filter((r) => where.id.in.includes(r.id)));
    const reads: Record<string, jest.Mock> = {
      order: reader(orders),
      invoice: reader(invoices),
    };
    const model = (name: string) =>
      new Proxy(
        {},
        {
          get: (_t, op: string) => {
            if (/^(create|update|upsert|delete)/.test(op))
              return jest.fn(async () => writes.push(`${name}.${op}`));
            if (op === "findMany" && reads[name]) return reads[name];
            return jest.fn(async () => null);
          },
        },
      );
    const client = new Proxy({}, { get: (_t, name: string) => model(name) });
    const prisma = new Proxy(
      {
        forTenant: () => client,
        getTenantId: () => "t1",
        tenantConfig: { findUnique: jest.fn(async () => ({ businessName: "Seller" })) },
        $transaction: jest.fn(async () => writes.push("$transaction")),
        $executeRaw: jest.fn(async () => writes.push("$executeRaw")),
      } as any,
      { get: (t, k: string) => (k in t ? t[k] : model(k)) },
    );
    const storage = {
      upload: jest.fn(async () => "k"),
      presignedUrl: jest.fn(async (k: string) => `https://signed/${k}`),
    } as any;
    const policies = {
      // "registry-default" = a tenant with no stored row: PolicyService.resolve returns the entry default.
      resolve: jest.fn(async () =>
        allPaths === "registry-default"
          ? policyEntry("orders.packingSlipAllPaths")?.default
          : allPaths
            ? "all_paths"
            : "ship_only",
      ),
    } as any;
    return {
      svc: new PackingSlipService(prisma, storage, policies),
      storage,
      writes,
      reads,
    };
  }

  it("guard: print writes no order, stock, invoice or payment row", async () => {
    const { svc, writes, storage } = buildTrapped([full("a")], [inv("i1")]);
    const res = await svc.generate(["a"], ["i1"]);
    expect(res.included).toEqual(["a", "i1"]);
    expect(writes).toEqual([]);
    expect(storage.upload).toHaveBeenCalledTimes(1);
  });

  it("invoice of another tenant", async () => {
    const { svc, storage } = buildTrapped([], [inv("mine")]);
    await expect(svc.generate([], ["foreign"])).rejects.toThrow(NotFoundException);
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it("an invoice reads its own items, ordered by position", async () => {
    const { svc, reads } = buildTrapped([], [inv("i1")]);
    await svc.generate([], ["i1"]);
    const sel = reads.invoice.mock.calls[0][0].select;
    expect(sel.items.orderBy).toEqual([{ position: "asc" }, { createdAt: "asc" }, { id: "asc" }]);
    expect(Object.keys(sel.items.select)).not.toEqual(expect.arrayContaining(["unitPrice"]));
    expect(JSON.stringify(sel)).not.toMatch(/price|tax|discount|total|balance|creditNote/i);
    expect(sel.shipTo).toBe(true); // W-3703
  });

  it("W-3703: an order reads the ship-to of its live invoices", async () => {
    const { svc, findMany } = build([full("a")]);
    await svc.generate(["a"]);
    expect(findMany.mock.calls[0][0].select.invoices).toEqual({
      where: { status: { not: "VOID" } },
      select: { shipTo: true },
    });
  });

  it("ROUTE order prints only behind orders.packingSlipAllPaths", async () => {
    const route = full("r", { fulfillPath: FulfillPath.ROUTE });
    const off = buildTrapped([route], []);
    expect((await off.svc.generate(["r"])).skipped).toEqual([
      { orderId: "r", outcome: "NOT_CARRIER_ORDER" },
    ]);
    const on = buildTrapped([route], [], true);
    expect((await on.svc.generate(["r"])).included).toEqual(["r"]);
  });

  // I-213: the default is every order. A tenant with no stored row prints a route order's invoice.
  it("a route order's invoice gets a slip when the tenant has no stored setting (the default)", async () => {
    const routeInv = inv("ri", {
      order: { id: "o9", orderNumber: "N-9", fulfillPath: FulfillPath.ROUTE },
    });
    const { svc, storage } = buildTrapped([], [routeInv], "registry-default");
    const res = await svc.generate([], ["ri"]);
    expect(res.included).toEqual(["ri"]);
    expect(storage.upload).toHaveBeenCalledTimes(1);
  });

  it("a route order prints by default when no policy service is wired", async () => {
    const { svc } = build([full("r", { fulfillPath: FulfillPath.ROUTE })]);
    expect((await svc.generate(["r"])).included).toEqual(["r"]);
  });

  it("a tenant set to ship_only still gets no slip for a route order's invoice", async () => {
    const routeInv = inv("ri", {
      order: { id: "o9", orderNumber: "N-9", fulfillPath: FulfillPath.ROUTE },
    });
    const { svc, storage } = buildTrapped([], [routeInv], false);
    const res = await svc.generate([], ["ri"]);
    expect(res.included).toEqual([]);
    expect(res.skipped).toEqual([{ orderId: "ri", outcome: "NOT_CARRIER_ORDER" }]);
    expect(storage.upload).not.toHaveBeenCalled();
  });
});

describe("PackingSlipService: Total by product setting (W-2719)", () => {
  const product = (id: string) => ({
    id,
    name: id,
    variantName: id,
    parentProductId: "fam",
    tenantId: "t1",
    parent: { name: "Acme Pod", tenantId: "t1" },
    unit: "each",
    unitsPerBox: null,
  });
  const lineItems = ["a", "b"].map((id) => ({
    name: null,
    productId: id,
    product: product(id),
    qty: 2,
    boxes: null,
    pieces: null,
    unitLabel: null,
    status: "PENDING",
  }));

  async function pagesFor(places: string | null) {
    const render = jest.requireMock("@react-pdf/renderer").renderToBuffer as jest.Mock;
    render.mockClear();
    const { svc } = build([full("a", { lineItems })]);
    const systemConfig = {
      getAll: jest.fn(async () =>
        places == null ? {} : { "invoice.productTotalsPlaces": places },
      ),
    };
    (svc as unknown as { systemConfig: unknown }).systemConfig = systemConfig;
    await svc.generate(["a"]);
    return (render.mock.calls[0] as any)[0].props.pages;
  }

  it("prints the list when the packing slip is picked", async () => {
    const [page] = await pagesFor('["packingSlip"]');
    expect(page.productTotals.map((r: { headline: string }) => r.headline)).toEqual(["4 pcs"]);
  });

  it.each([null, "[]", '["invoicePdf"]'])("prints none otherwise (%s)", async (places) => {
    const [page] = await pagesFor(places);
    expect(page).not.toHaveProperty("productTotals");
  });

  it("adds up a picked product line", async () => {
    const render = jest.requireMock("@react-pdf/renderer").renderToBuffer as jest.Mock;
    render.mockClear();
    const kits = ["Mango", "Lime"].map((f, i) => ({
      ...lineItems[i],
      product: {
        ...product(lineItems[i].productId),
        name: `Acme Kit 30K ${f} 5-CT`,
        parentProductId: null,
        parent: null,
      },
    }));
    const { svc } = build([full("a", { lineItems: kits })]);
    (svc as unknown as { systemConfig: unknown }).systemConfig = {
      getAll: jest.fn(async () => ({
        "invoice.productTotalsPlaces": '["packingSlip"]',
        "invoice.productLines": JSON.stringify([
          { name: "Acme Kit 30K", products: kits.map((k) => k.product.name) },
        ]),
      })),
    };
    await svc.generate(["a"]);
    const [page] = (render.mock.calls[0] as any)[0].props.pages;
    expect(page.productTotals.map((r: any) => [r.name, r.headline])).toEqual([
      ["Acme Kit 30K", "4 pcs"],
    ]);
  });

  it("still prints the slip, without the list, when the setting can't be read", async () => {
    const render = jest.requireMock("@react-pdf/renderer").renderToBuffer as jest.Mock;
    render.mockClear();
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { svc } = build([full("a", { lineItems })]);
    (svc as unknown as { systemConfig: unknown }).systemConfig = {
      getAll: jest.fn().mockRejectedValue(new Error("db down")),
    };
    await expect(svc.generate(["a"])).resolves.toMatchObject({ included: ["a"] });
    expect((render.mock.calls[0] as any)[0].props.pages[0]).not.toHaveProperty("productTotals");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("PackingSlipService: order notes setting (W-3737)", () => {
  async function pagesFor(policies: unknown) {
    const render = jest.requireMock("@react-pdf/renderer").renderToBuffer as jest.Mock;
    render.mockClear();
    const { svc, findMany } = build([full("a", { notes: "Gate 4" })]);
    (svc as unknown as { policies: unknown }).policies = policies;
    await svc.generate(["a"]);
    expect(findMany.mock.calls[0][0].select).toMatchObject({ notes: true });
    expect(JSON.stringify(findMany.mock.calls[0][0].select.customer)).not.toMatch(/notes/);
    return (render.mock.calls[0] as any)[0].props.pages;
  }
  const stored = (value: string) => ({
    resolve: jest.fn(async (_t: string, key: string) =>
      key === "orders.packingSlipNotes" ? value : "all_paths",
    ),
  });

  it("prints them when the business chose so", async () => {
    expect((await pagesFor(stored("show")))[0].notes).toBe("Gate 4");
  });

  it("prints none by default", async () => {
    const byDefault = stored(policyEntry("orders.packingSlipNotes")?.default as string);
    for (const policies of [byDefault, undefined])
      expect((await pagesFor(policies))[0]).not.toHaveProperty("notes");
  });
});
