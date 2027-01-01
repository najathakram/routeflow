/**
 * Purchase order and movement routes follow the shared cost rule (maySeeCost), asked in the service so it holds
 * whatever the permissions mode is. Routes tested through the real controller with the service mocked at its boundary;
 * the rule itself (`costVisibleFor`, `getValuationFor`) runs for real against a mocked deny list.
 */
import * as fs from "fs";
import * as path from "path";
import { UserRole } from "@prisma/client";
import { InventoryController } from "./inventory.controller";
import { InventoryService } from "./inventory.service";

const mockDenied = jest.fn();
jest.mock("../auth/permissions/operator-denied-groups", () => ({
  operatorDeniedGroups: (...a: unknown[]) => mockDenied(...a),
}));

const admin = { sub: "u1", id: "u1", tenantId: "t1", role: UserRole.TENANT_ADMIN } as never;
const operator = { sub: "u2", id: "u2", tenantId: "t1", role: UserRole.OPERATOR } as never;
const driver = { sub: "u3", id: "u3", tenantId: "t1", role: UserRole.DRIVER } as never;

const logger = { warn: jest.fn() };
const rule = (viewer: unknown) =>
  InventoryService.prototype.costVisibleFor.call({ prisma: {}, logger } as never, viewer as never);

const po = () => ({
  id: "po1",
  poNumber: "PO-1",
  status: "SENT",
  totalAmount: "240.00",
  items: [{ id: "i1", qtyOrdered: "24", unitCost: "10.0000", totalCost: "240.00" }],
});

function build(costVisible: boolean) {
  const svc: Record<string, jest.Mock> = {
    costVisibleFor: jest.fn().mockResolvedValue(costVisible),
    listPurchaseOrders: jest.fn().mockResolvedValue({ data: [po()], meta: { total: 1 } }),
    getPurchaseOrder: jest.fn().mockResolvedValue(po()),
    createPurchaseOrder: jest.fn().mockResolvedValue(po()),
    updatePurchaseOrder: jest.fn().mockResolvedValue(po()),
    sendPurchaseOrder: jest.fn().mockResolvedValue(po()),
    receivePurchaseOrder: jest.fn().mockResolvedValue(po()),
    createPoCharge: jest.fn().mockResolvedValue({ id: "c1", amount: 25, taxAmount: 0 }),
    voidPoCharge: jest.fn().mockResolvedValue({ id: "c1", amount: 25, taxAmount: 0 }),
    closePurchaseOrder: jest.fn().mockResolvedValue(po()),
    cancelPurchaseOrder: jest.fn().mockResolvedValue(po()),
    reopenPurchaseOrder: jest.fn().mockResolvedValue(po()),
    recordPurchase: jest.fn().mockResolvedValue({
      id: "m9",
      quantity: "5",
      unitCost: "2.5",
      avgCostAfter: "2.4",
      costValue: null,
    }),
    recordAdjustment: jest.fn().mockResolvedValue({
      id: "m8",
      quantity: "-1",
      unitCost: null,
      avgCostAfter: "2.4",
      costValue: "2.4",
    }),
    listMovements: jest.fn().mockResolvedValue({
      data: [{ id: "m1", quantity: "5", unitCost: "2.5", avgCostAfter: "2.4", costValue: null }],
      meta: { total: 1 },
    }),
  };
  const poPdf = { generate: jest.fn().mockResolvedValue("https://files.test/po.pdf") };
  const poSendEmail = { send: jest.fn().mockResolvedValue({ sentTo: "a@acme.test" }) };
  const c = new InventoryController(
    svc as never,
    {} as never,
    poPdf as never,
    poSendEmail as never,
  );
  return { c, svc, poPdf, poSendEmail };
}

describe.each([
  ["a caller who may see cost", true],
  ["a caller who may not", false],
])("PO and movement responses for %s", (_n, visible) => {
  const expectedTotal = visible ? "240.00" : null;
  const expectedCost = visible ? "10.0000" : null;
  const check = (r: any) => {
    expect(r.costVisible).toBe(visible);
    expect(r.totalAmount).toBe(expectedTotal);
    expect(r.items[0].unitCost).toBe(expectedCost);
    expect(r.items[0].qtyOrdered).toBe("24");
  };

  it("list, detail, create, patch, send, receive, close, cancel and reopen", async () => {
    const { c } = build(visible);
    const page: any = await c.listPOs({} as never, admin);
    expect(page.costVisible).toBe(visible);
    check(page.data[0]);
    check(await c.getPO("po1", admin));
    check(await c.createPO({} as never, admin));
    check(await c.updatePO("po1", { notes: "x" } as never, admin));
    check(await c.sendPO("po1", admin, {} as never));
    check(await c.receivePO("po1", {} as never, admin));
    check(await c.closePO("po1", admin));
    check(await c.cancelPO("po1", admin));
    check(await c.reopenPO("po1", admin));
  });

  it("charges", async () => {
    const { c } = build(visible);
    const made: any = await c.createPoCharge("po1", {} as never, undefined, admin);
    const voided: any = await c.voidPoCharge("po1", "c1", admin);
    for (const r of [made, voided]) expect(r.amount).toBe(visible ? 25 : null);
  });

  it("the movement POSTs return the stored row with the server's cost columns nulled when hidden", async () => {
    const { c } = build(visible);
    const bought: any = await c.recordPurchase({} as never, admin);
    const adjusted: any = await c.recordAdjustment({} as never, admin, "key-1");
    expect(bought.unitCost).toBe(visible ? "2.5" : null);
    expect(bought.avgCostAfter).toBe(visible ? "2.4" : null);
    expect(adjusted.avgCostAfter).toBe(visible ? "2.4" : null);
    expect(adjusted.costValue).toBe(visible ? "2.4" : null);
    expect(bought.quantity).toBe("5");
    expect(adjusted).not.toHaveProperty("costVisible");
  });

  it("movements: costVisible beside data and meta, not on the rows", async () => {
    const { c } = build(visible);
    const r: any = await c.listMovements({} as never, admin);
    expect(r.costVisible).toBe(visible);
    expect(r.meta).toEqual({ total: 1 });
    expect(r.data[0].unitCost).toBe(visible ? "2.5" : null);
    expect(r.data[0].avgCostAfter).toBe(visible ? "2.4" : null);
    expect(r.data[0]).not.toHaveProperty("costVisible");
  });
});

describe("W-3289 C-1: a repeated restock follows the cost rule", () => {
  it("passes the key on and nulls the cost columns for a caller who may not see cost", async () => {
    const { c, svc } = build(false);
    svc.recordPurchase.mockResolvedValue({
      id: "m9",
      quantity: "10",
      unitCost: "5",
      avgCostAfter: "2.2727",
      costValue: "50",
      replayed: true,
    });
    const r: any = await c.recordPurchase({} as never, operator, "key-1");
    expect(svc.recordPurchase).toHaveBeenCalledWith({}, "u2", "key-1");
    expect(r).toMatchObject({
      replayed: true,
      quantity: "10",
      unitCost: null,
      avgCostAfter: null,
      costValue: null,
    });
  });
});

describe("a caller who may not see cost: documents and writes", () => {
  it("the PDF is a 403 and nothing is generated", async () => {
    const { c, poPdf } = build(false);
    await expect(c.getPOPdf("po1", operator)).rejects.toMatchObject({ status: 403 });
    expect(poPdf.generate).not.toHaveBeenCalled();
  });

  it("send with email is a 403 and nothing is sent; marking as sent without email is allowed", async () => {
    const { c, poSendEmail, svc } = build(false);
    await expect(
      c.sendPO("po1", operator, { email: true, to: "x@acme.test" } as never),
    ).rejects.toMatchObject({ status: 403 });
    expect(poSendEmail.send).not.toHaveBeenCalled();
    await c.sendPO("po1", operator, {} as never);
    expect(svc.sendPurchaseOrder).toHaveBeenCalledWith("po1");
  });

  it("the PDF and email still work with cost rights", async () => {
    const { c, poPdf, poSendEmail } = build(true);
    await expect(c.getPOPdf("po1", admin)).resolves.toEqual({ url: "https://files.test/po.pdf" });
    await c.sendPO("po1", admin, { email: true } as never);
    expect(poSendEmail.send).toHaveBeenCalled();
    expect(poPdf.generate).toHaveBeenCalled();
  });

  it("the patch hands the service the answer, so the service can refuse items", async () => {
    const { c, svc } = build(false);
    await c.updatePO("po1", { items: [] } as never, operator);
    expect(svc.updatePurchaseOrder).toHaveBeenCalledWith("po1", { items: [] }, "u2", false);
  });
});

describe("InventoryService.costVisibleFor (the one rule, whatever the permissions mode)", () => {
  beforeEach(() => mockDenied.mockReset());

  it("admin sees cost", async () => {
    mockDenied.mockResolvedValue([]);
    await expect(rule(admin)).resolves.toBe(true);
  });
  it("an operator holding PRICING sees it; one without does not", async () => {
    mockDenied.mockResolvedValue(["FINANCE"]);
    await expect(rule(operator)).resolves.toBe(true);
    mockDenied.mockResolvedValue(["PRICING"]);
    await expect(rule(operator)).resolves.toBe(false);
  });
  it("a driver never sees it", async () => {
    mockDenied.mockResolvedValue([]);
    await expect(rule(driver)).resolves.toBe(false);
  });
  it("an operator whose groups could not be read fails closed", async () => {
    mockDenied.mockRejectedValue(new Error("db down"));
    await expect(rule(operator)).resolves.toBe(false);
  });
});

describe("InventoryService.getValuationFor (PRICING)", () => {
  const run = (denied: string[]) => {
    mockDenied.mockResolvedValue(denied);
    const self = { prisma: {}, getValuation: jest.fn().mockResolvedValue({ totalValue: 1 }) };
    return {
      self,
      result: InventoryService.prototype.getValuationFor.call(self as never, operator as never),
    };
  };
  it("PRICING only reads", async () => {
    const { result } = run(["REPORTS"]);
    await expect(result).resolves.toEqual({ totalValue: 1 });
  });
  it("REPORTS only is refused", async () => {
    const { self, result } = run(["PRICING"]);
    await expect(result).rejects.toMatchObject({ status: 403 });
    expect(self.getValuation).not.toHaveBeenCalled();
  });
  it("an unreadable deny list is a 403, not a 500", async () => {
    mockDenied.mockRejectedValue(new Error("db down"));
    const self = { prisma: {}, logger, getValuation: jest.fn() };
    await expect(
      InventoryService.prototype.getValuationFor.call(self as never, operator as never),
    ).rejects.toMatchObject({ status: 403 });
    expect(self.getValuation).not.toHaveBeenCalled();
  });
  it("neither is a 403 and nothing is read", async () => {
    const { self, result } = run(["PRICING", "REPORTS"]);
    await expect(result).rejects.toMatchObject({ status: 403 });
    expect(self.getValuation).not.toHaveBeenCalled();
  });
});

describe("InventoryService.updatePurchaseOrder without cost rights", () => {
  it("an items change is a 403 with the agreed words, before any read or write", async () => {
    const self = { prisma: {}, stockTx: jest.fn(), lockPurchaseOrder: jest.fn() };
    await expect(
      InventoryService.prototype.updatePurchaseOrder.call(
        self as never,
        "po1",
        { items: [{}] } as never,
        "u2",
        false,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: expect.objectContaining({
        message:
          "You need cost permission to change the items on this purchase order. Ask an admin.",
      }),
    });
    expect(self.stockTx).not.toHaveBeenCalled();
  });
});

describe("sweep pin: every PO and movement route goes through a redactor or a refusal", () => {
  const src = fs.readFileSync(path.join(__dirname, "inventory.controller.ts"), "utf8");
  const blocks = src
    .split(/\n(?=  @(?:Get|Post|Patch|Put|Delete)\()/)
    .filter((b) => /^  @(Get|Post|Patch|Put|Delete)\(/.test(b));
  const costRoutes = blocks.filter((b) =>
    /@(?:Get|Post|Patch)\("(?:purchase-orders|movements)/.test(b),
  );
  // the CSV export blanks its cell in the exporter.
  const allowed = ['"movements/export.csv"'];

  it("finds the routes", () => expect(costRoutes.length).toBeGreaterThanOrEqual(11));

  it.each(costRoutes.map((b) => [b.match(/@(?:Get|Post|Patch)\(("[^"]+")/)![1], b]))(
    "%s",
    (route, block) => {
      if (allowed.includes(route as string)) return;
      expect(block as string).toMatch(/redact(?:Purchase|Po|Movement)|costNeededForDocument/);
    },
  );

  it("the CSV passes the answer to the exporter", () => {
    expect(src).toMatch(/costVisible: await this\.inventoryService\.costVisibleFor/);
  });
});
