/**
 * Row 562 S2a (specs/inventory-reset/PLAN.md §4), real Postgres: the stock reset PREVIEW resolves the scope and judges
 * every product the way the apply (S2b) will, and reads only this tenant.
 *
 *  T1   category "Snacks" to 0: a family variant with no own category is in (its family's category); the FAMILY row is
 *       left out; a blank own category falls through to the family; a product of another category is not in scope.
 *  T2   "2 Box": A (12 a box) 24, C (ProductUnit Box 12, Case 24) 24, B (no pack, no rows) left out NO_SUCH_UNIT.
 *  T10  a product already in another OPEN count is left out and listed with that count's name.
 *  T12  an OPERATOR's "All products" is 403 RESET_ALL_ADMIN_ONLY; the same OPERATOR's chosen scope is answered.
 *  T17  inactive products under All are left out unless includeInactive.
 *  X1   cross-tenant: a chosen product id of ANOTHER tenant refuses the preview (400 RESET_UNKNOWN_PRODUCTS); a
 *       category of the same name in the other tenant is never counted; another tenant's family is never followed.
 *  X2   nothing is written: product stock, sessions, lines and movements are unchanged after every preview.
 *  O1   openOrderCount counts this tenant's PENDING and CONFIRMED orders with a line on an eligible product, each once.
 *  U1   a missing id and another tenant's id refuse with the SAME code and message; a chosen inactive or FAMILY
 *       product is never "unknown", it is left out with its own reason.
 */
import { randomUUID } from "crypto";
import { describeDb } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockResetService } from "./stock-reset.service";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "stock-reset-preview.db.spec";
const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("Row 562 S2a - the stock reset preview (real Postgres)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let svc: StockResetService;
  const tenants: string[] = [];

  beforeAll(async () => {
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    svc = new StockResetService(prisma);
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenants) {
      try {
        await prisma.orderItem.deleteMany({ where: { tenantId } });
        await prisma.order.deleteMany({ where: { tenantId } });
        await prisma.customer.deleteMany({ where: { tenantId } });
        await prisma.stockCountLine.deleteMany({ where: { tenantId } });
        await prisma.stockCountSession.deleteMany({ where: { tenantId } });
        await prisma.productUnit.deleteMany({ where: { tenantId } });
        await prisma.product.updateMany({ where: { tenantId }, data: { parentProductId: null } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      } catch (e) {
        console.error(`${SPEC} cleanup failed for tenant ${tenantId}:`, e);
      }
    }
    await prisma.$disconnect();
  });

  async function world(label: string, role: "OPERATOR" | "TENANT_ADMIN" = "TENANT_ADMIN") {
    seq += 1;
    const slug = assertTestTenant(`qa-562a-${RUN}-${seq}-${label}`, SPEC);
    const tenant = await prisma.tenant.create({ data: { slug, name: `562 S2a ${slug}` } });
    tenants.push(tenant.id);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role, tenantId: tenant.id },
    });
    const product = (data: Record<string, unknown>) =>
      prisma.product.create({
        data: {
          id: randomUUID(),
          unit: "",
          pricePerUnit: 10,
          currentStock: 12,
          averageCost: 2,
          costingMethod: "AVCO",
          tenantId: tenant.id,
          ...data,
        } as any,
      });
    const viewer = (r: string = role) =>
      ({ sub: user.id, role: r, tenantId: tenant.id, username: slug }) as any;
    const preview = (body: any, r?: string) =>
      ctx.run(tenant.id, () => svc.preview(viewer(r), body));
    let orders = 0;
    let customerId: string | null = null;
    /** One order of `status` with `lines` order lines, each 1 piece of `productId`. */
    const order = async (status: string, productId: string, lines = 1) => {
      if (!customerId) {
        const buyer = await prisma.user.create({
          data: {
            email: `${slug}-buyer@example.invalid`,
            username: `${slug}-buyer`,
            role: "CUSTOMER",
            tenantId: tenant.id,
          } as any,
        });
        customerId = (
          await prisma.customer.create({
            data: {
              userId: buyer.id,
              businessName: `562 ${slug}`,
              contactName: "562",
              tenantId: tenant.id,
            } as any,
          })
        ).id;
      }
      orders += 1;
      const o = await prisma.order.create({
        data: {
          customerId,
          tenantId: tenant.id,
          status: status as never,
          orderNumber: `562-${RUN}-${seq}-${orders}`,
          subtotal: "1",
          total: "1",
        } as any,
      });
      for (let i = 0; i < lines; i++) {
        await prisma.orderItem.create({
          data: {
            orderId: o.id,
            productId,
            tenantId: tenant.id,
            qty: 1,
            unitPrice: 1,
            subtotal: 1,
          } as any,
        });
      }
      return o;
    };
    return { tenantId: tenant.id, userId: user.id, product, preview, order };
  }

  const chosen = (extra: Record<string, unknown>) => ({
    kind: "chosen",
    categories: [],
    includeUncategorized: false,
    productIds: [],
    ...extra,
  });
  const err = (e: any) => ({ status: e?.getStatus?.(), code: e?.getResponse?.()?.code });
  const fullErr = (e: any) => ({ status: e?.getStatus?.(), body: e?.getResponse?.() });

  /** Everything a preview must never change. */
  async function snapshot(tenantId: string) {
    const products = await prisma.product.findMany({
      where: { tenantId },
      select: { id: true, currentStock: true },
      orderBy: { id: "asc" },
    });
    return {
      stock: products.map((p) => `${p.id}=${p.currentStock}`).join(","),
      sessions: await prisma.stockCountSession.count({ where: { tenantId } }),
      lines: await prisma.stockCountLine.count({ where: { tenantId } }),
      movements: await prisma.stockMovement.count({ where: { tenantId } }),
    };
  }

  it("T1 'Snacks' to 0: the variant without its own category is in, the FAMILY row is out, X2 nothing written", async () => {
    const w = await world("t1");
    const fam = await w.product({
      name: "Chips family",
      kind: "FAMILY",
      category: "Snacks",
      currentStock: 0,
    });
    const v = await w.product({
      name: "Chips classic",
      kind: "VARIANT",
      parentProductId: fam.id,
      category: null,
    });
    const blank = await w.product({
      name: "Chips salt",
      kind: "VARIANT",
      parentProductId: fam.id,
      category: "",
    });
    const own = await w.product({ name: "Pretzels", category: "snacks" });
    await w.product({ name: "Cola", category: "Drinks" });
    const before = await snapshot(w.tenantId);

    const p = await w.preview({
      scope: chosen({ categories: ["Snacks"] }),
      target: { qty: 0, unitLabel: null },
      includeInactive: false,
    });

    const ids = p.sample.map((s) => s.productId).sort();
    console.log(
      `562-T1 observed: productCount=${p.productCount} excluded=${JSON.stringify(p.excluded)} sample=${ids.length}`,
    );
    expect(ids).toEqual([v.id, blank.id, own.id].sort());
    expect(p.productCount).toBe(3);
    expect(p.excluded.FAMILY).toBe(1);
    expect(p.sample.find((s) => s.productId === v.id)).toMatchObject({
      current: 12,
      target: 0,
      delta: -12,
    });
    expect(p.unitsRemoved).toBe(36);
    expect(p.valueBefore).toBe(72);
    expect(p.valueAfter).toBe(0);
    expect(p.goingOutOfStock).toBe(3);
    expect(await snapshot(w.tenantId)).toEqual(before);
  });

  it("T2 '2 Box': A (12/box) 24, C (row Box 12) 24, B (no pack) left out NO_SUCH_UNIT", async () => {
    const w = await world("t2");
    const a = await w.product({ name: "A", category: "T2", unitsPerBox: 12, unit: "Box" });
    const b = await w.product({ name: "B", category: "T2" });
    const c = await w.product({ name: "C", category: "T2" });
    await prisma.productUnit.createMany({
      data: [
        { tenantId: w.tenantId, productId: c.id, label: "Box", factorToBase: 12 },
        { tenantId: w.tenantId, productId: c.id, label: "Case", factorToBase: 24 },
      ],
    });

    const p = await w.preview({
      scope: chosen({ categories: ["T2"] }),
      target: { qty: 2, unitLabel: "Box" },
      includeInactive: false,
    });

    const target = Object.fromEntries(p.sample.map((s) => [s.productId, s.target]));
    console.log(
      `562-T2 observed: A=${target[a.id]} B=${target[b.id]} C=${target[c.id]} excluded=${JSON.stringify(p.excluded)}`,
    );
    expect(target[a.id]).toBe(24);
    expect(target[c.id]).toBe(24);
    expect(target[b.id]).toBeUndefined();
    expect(p.excluded.NO_SUCH_UNIT).toBe(1);
    expect(p.unitOptions).toEqual(
      expect.arrayContaining([
        { unitLabel: "Box", productCount: 2 },
        { unitLabel: "Case", productCount: 1 },
      ]),
    );
  });

  it("T10 a product in another OPEN count is left out and listed with that count", async () => {
    const w = await world("t10");
    const x = await w.product({ name: "X", category: "T10" });
    await w.product({ name: "Y", category: "T10" });
    const s = await prisma.stockCountSession.create({
      data: { tenantId: w.tenantId, startedById: w.userId, name: "Aisle 3" },
    });
    await prisma.stockCountLine.create({
      data: {
        tenantId: w.tenantId,
        sessionId: s.id,
        productId: x.id,
        countedQty: 5,
        expectedQty: 12,
        countedById: w.userId,
      },
    });

    const p = await w.preview({
      scope: chosen({ categories: ["T10"] }),
      target: { qty: 0, unitLabel: null },
      includeInactive: false,
    });

    expect(p.productCount).toBe(1);
    expect(p.excluded.IN_OPEN_COUNT).toBe(1);
    expect(p.openCounts).toEqual([{ sessionId: s.id, sessionName: "Aisle 3", productCount: 1 }]);
  });

  it("T12 an OPERATOR: All is 403 RESET_ALL_ADMIN_ONLY, chosen is answered, an admin reads All", async () => {
    const w = await world("t12", "OPERATOR");
    await w.product({ name: "Op", category: "T12" });
    const all = await w
      .preview({
        scope: { kind: "all" },
        target: { qty: 0, unitLabel: null },
        includeInactive: false,
      })
      .catch((e) => e);
    console.log(`562-T12 observed: operator All -> ${JSON.stringify(err(all))}`);
    expect(err(all)).toEqual({ status: 403, code: "RESET_ALL_ADMIN_ONLY" });

    const p = await w.preview({
      scope: chosen({ categories: ["T12"] }),
      target: { qty: 0, unitLabel: null },
      includeInactive: false,
    });
    expect(p.productCount).toBe(1);

    const admin = await w.preview(
      { scope: { kind: "all" }, target: { qty: 0, unitLabel: null }, includeInactive: false },
      "TENANT_ADMIN",
    );
    expect(admin.productCount).toBe(1);
  });

  it("T17 inactive products under All are left out unless includeInactive", async () => {
    const w = await world("t17");
    await w.product({ name: "On" });
    await w.product({ name: "Off", isActive: false });
    const body = { scope: { kind: "all" }, target: { qty: 0, unitLabel: null } };

    const off = await w.preview({ ...body, includeInactive: false });
    const on = await w.preview({ ...body, includeInactive: true });
    console.log(
      `562-T17 observed: without=${off.productCount} with=${on.productCount} inactiveCount=${off.inactiveCount}`,
    );
    expect(off.productCount).toBe(1);
    expect(off.excluded.INACTIVE).toBe(1);
    expect(off.inactiveCount).toBe(1);
    expect(on.productCount).toBe(2);
    expect(on.previewToken).not.toBe(off.previewToken);
  });

  it("X1 cross-tenant: another tenant's product id refuses the preview; its same-named category and family are never read", async () => {
    const a = await world("x1a");
    const b = await world("x1b");
    const mine = await a.product({ name: "Mine", category: "Shared" });
    const theirs = await b.product({ name: "Theirs", category: "Shared" });
    const theirFamily = await b.product({
      name: "Their family",
      kind: "FAMILY",
      category: "Shared",
    });
    // A variant row in tenant A pointing at tenant B's family (never valid data): the family is not followed.
    const orphan = await a.product({
      name: "Orphan",
      kind: "VARIANT",
      parentProductId: theirFamily.id,
      category: null,
    });
    const beforeB = await snapshot(b.tenantId);

    const foreign = await a
      .preview({
        scope: chosen({ productIds: [mine.id, theirs.id] }),
        target: { qty: 0, unitLabel: null },
        includeInactive: false,
      })
      .catch((e) => e);
    console.log(`562-X1 observed: foreign id -> ${JSON.stringify(err(foreign))}`);
    expect(err(foreign)).toEqual({ status: 400, code: "RESET_UNKNOWN_PRODUCTS" });

    const p = await a.preview({
      scope: chosen({ categories: ["Shared"] }),
      target: { qty: 0, unitLabel: null },
      includeInactive: false,
    });
    expect(p.sample.map((s) => s.productId)).toEqual([mine.id]);
    expect(p.sample.map((s) => s.productId)).not.toContain(orphan.id);

    const all = await a.preview({
      scope: { kind: "all" },
      target: { qty: 0, unitLabel: null },
      includeInactive: false,
    });
    expect(all.sample.map((s) => s.productId).sort()).toEqual([mine.id, orphan.id].sort());
    expect(await snapshot(b.tenantId)).toEqual(beforeB);
  });

  it("O1 openOrderCount: PENDING and CONFIRMED count once each; DRAFT, DELIVERED, CANCELLED and another tenant's do not", async () => {
    const w = await world("o1");
    const other = await world("o1x");
    const p = await w.product({ name: "Ordered" });
    const theirs = await other.product({ name: "Ordered elsewhere" });
    await w.order("PENDING", p.id, 2); // two lines, one order
    await w.order("CONFIRMED", p.id);
    for (const status of ["DRAFT", "DELIVERED", "CANCELLED"]) await w.order(status, p.id);
    await other.order("PENDING", theirs.id);
    const before = await snapshot(w.tenantId);

    const preview = await w.preview({
      scope: chosen({ productIds: [p.id] }),
      target: { qty: 0, unitLabel: null },
      includeInactive: false,
    });
    console.log(`562-O1 observed: openOrderCount=${preview.openOrderCount}`);
    expect(preview.openOrderCount).toBe(2);
    expect(await snapshot(w.tenantId)).toEqual(before);
  });

  it("U1 a missing id and another tenant's id refuse identically; chosen inactive and FAMILY products are left out, not unknown", async () => {
    const a = await world("u1a");
    const b = await world("u1b");
    const mine = await a.product({ name: "Mine" });
    const theirs = await b.product({ name: "Theirs" });
    const off = await a.product({ name: "Off", isActive: false });
    const fam = await a.product({ name: "Family", kind: "FAMILY", currentStock: 0 });
    const ask = (ids: string[]) =>
      a
        .preview({
          scope: chosen({ productIds: ids }),
          target: { qty: 0, unitLabel: null },
          includeInactive: false,
        })
        .catch((e) => e);

    const missing = fullErr(await ask([mine.id, randomUUID()]));
    const foreign = fullErr(await ask([mine.id, theirs.id]));
    console.log(
      `562-U1 observed: missing=${JSON.stringify(missing)} foreign=${JSON.stringify(foreign)}`,
    );
    expect(missing).toEqual({
      status: 400,
      body: {
        code: "RESET_UNKNOWN_PRODUCTS",
        message: "Some chosen products were not found. Refresh and choose again.",
      },
    });
    expect(foreign).toEqual(missing);

    const kept = await ask([mine.id, off.id, fam.id]);
    expect(kept).not.toBeInstanceOf(Error);
    expect(kept.productCount).toBe(1);
    expect(kept.excluded).toMatchObject({ INACTIVE: 1, FAMILY: 1 });
  });
});
