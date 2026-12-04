/**
 * B1659 owner report (R-1 to R-5), real Postgres: throwaway `qa-b1659rpt-*` tenants, each with an order that is out of
 * step with its invoice. The script `apps/api/scripts/report-out-of-step-detail.mjs` is SPAWNED against the local
 * database with a finder-shaped JSON file, and the Markdown it writes is read back. Money comes out of the pricing
 * helpers (a boxed line: 2 boxes and 6 pieces at a $24 box price is $60.00, never qty * price). Runs only under
 * `npm run local:test:db`. No client data: every name, number and figure here is made up.
 */
import { spawnSync } from "child_process";
import { randomUUID } from "crypto";
import * as fs from "fs";
import { createRequire } from "module";
import * as os from "os";
import * as path from "path";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

const { assertTestTenant } = createRequire(__filename)(
  "../../../../scripts/lib/test-tenants.cjs",
) as { assertTestTenant: (slug: string, caller: string) => string };

const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/report-out-of-step-detail.mjs");
const RUN = randomUUID().slice(0, 8);
const WEB = "https://app.example.test";
const SHOP = "Acme Report Shop";
const BUYER = "Acme Report Buyer";
const BOXED = "Acme Boxed Tray";
const PLAIN = "Acme Plain Item";
let seq = 0;

interface Opts {
  /** Line A is billed 3 (not 2) times; there is no boxed line B. */
  overBilled?: boolean;
  /** Line A's invoice line lost its link; there is no boxed line B; the money is equal. */
  broken?: boolean;
  /** An invoice NOT linked to the order that bills the boxed line B for this much. */
  extraInvoice?: number;
  /** A credit note on the order's invoice for this much. */
  creditNote?: number;
  /** R-8: the boxed line B is billed on an UNLINKED invoice line (the finder code still says unbilled). */
  unlinkedBoxed?: boolean;
  /** R-9: an unlinked invoice line for a product that two live order lines carry. */
  ambiguousUnlinked?: boolean;
  /** R-9: an unlinked invoice line for a product no live order line carries. */
  unlinkedOther?: boolean;
  /** R-10: line A's invoice line points at a CANCELLED order line of the same product. */
  dangling?: boolean;
  /** R-10: an invoice line points at a cancelled line and no live line carries its product. */
  danglingNone?: boolean;
  /** R-11: an unlinked line for goods that a linked line already bills in full. */
  duplicate?: boolean;
  /** R-13: a VOID invoice on the order whose linked line bills the boxed line B. */
  voidLinked?: boolean;
  /** How the extra invoice ties to the order: by date and quantity (default), by naming the order, or not at all. */
  extraTie?: "qty" | "note" | "none";
  /** R-11b: the duplicate case with the boxed line B delivered and unbilled too. */
  duplicateWithB?: boolean;
}

// The "Codes said" line quotes the finder's linked-only reading on purpose; after pairing, an order that needs a look states no amount.
const noCodesLine = (md: string): string =>
  md
    .split("\n")
    .filter((l) => !l.includes("Codes said:"))
    .join("\n");
const raiseList = (md: string): string => {
  const a = md.indexOf("- Invoices to raise or correct:");
  return md.slice(a, md.indexOf("- To check", a));
};
const NO_AMOUNT = /\$[0-9,.]+ (under|over)-billed/;

describeDb("B1659 owner report: the affected-orders detail script", () => {
  let prisma: PrismaService;
  const tenants: string[] = [];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "rf-b1659rpt-db-"));

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      await (async () => {
        await prisma.creditNote.deleteMany({ where: { tenantId } });
        await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } });
        await prisma.invoice.deleteMany({ where: { tenantId } });
        await prisma.orderItem.deleteMany({ where: { order: { tenantId } } });
        await prisma.order.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.customer.deleteMany({ where: { tenantId } });
        await prisma.tenantConfig.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.deleteMany({ where: { id: tenantId } });
      })().catch(() => undefined);
    }
    await prisma?.$disconnect();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  async function seed(o: Opts = {}) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-b1659rpt-${RUN}-${seq}`,
      "report-out-of-step-detail.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: SHOP } });
    tenants.push(tenant.id);
    const tenantId = tenant.id;
    await prisma.tenantConfig.create({
      data: { tenantId, businessName: SHOP, ownerName: "Pat Acme", phone: "555-0100" } as any,
    });
    await prisma.user.create({
      data: {
        email: `admin-${slug}@example.invalid`,
        username: `admin-${slug}`,
        role: "TENANT_ADMIN",
        tenantId,
      },
    });
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: BUYER, contactName: BUYER, tenantId } as any,
    });
    const plain = await prisma.product.create({
      data: { name: PLAIN, unit: "ea", pricePerUnit: 10, tenantId } as any,
    });
    const boxed = await prisma.product.create({
      data: { name: BOXED, unit: "box", pricePerUnit: 24, tenantId } as any,
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-${slug}`,
        status: "DELIVERED",
        orderDate: new Date("2026-11-20T12:00:00Z"),
        deliveredAt: new Date("2026-11-21T12:00:00Z"),
        subtotal: 80,
        total: 80,
      } as any,
    });
    const billedQty = o.overBilled ? 3 : 2;
    const lineA = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: plain.id,
        qty: 2,
        deliveredQty: 2,
        invoicedQty: billedQty,
        unitPrice: 10,
        subtotal: 20,
        status: "CONFIRMED",
        tenantId,
      } as any,
    });
    const noBoxed =
      o.overBilled ||
      o.broken ||
      o.dangling ||
      o.danglingNone ||
      (o.duplicate && !o.duplicateWithB) ||
      o.ambiguousUnlinked ||
      o.unlinkedOther;
    let lineB: { id: string } | undefined;
    if (!noBoxed) {
      // 2 boxes and 6 pieces at a $24 box price: 2.5 boxes, $60.00. Delivered, and on no linked invoice line.
      lineB = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          productId: boxed.id,
          qty: 30,
          deliveredQty: 30,
          invoicedQty: 0,
          unitPrice: 24,
          subtotal: 60,
          boxes: 2,
          pieces: 6,
          unitsPerBox: 12,
          status: "CONFIRMED",
          tenantId,
        } as any,
      });
    }
    const other = await prisma.product.create({
      data: { name: "Acme Other Item", unit: "ea", pricePerUnit: 5, tenantId } as any,
    });
    if (o.ambiguousUnlinked)
      await prisma.orderItem.create({
        data: {
          orderId: order.id,
          productId: plain.id,
          qty: 2,
          deliveredQty: 2,
          invoicedQty: 0,
          unitPrice: 10,
          subtotal: 20,
          status: "CONFIRMED",
          tenantId,
        } as any,
      });
    const cancelled = async (productId: string) =>
      prisma.orderItem.create({
        data: {
          orderId: order.id,
          productId,
          qty: 2,
          deliveredQty: 0,
          invoicedQty: 0,
          unitPrice: 10,
          subtotal: 20,
          status: "CANCELLED",
          tenantId,
        } as any,
      });
    const deadA = o.dangling ? await cancelled(plain.id) : undefined;
    const deadOther = o.danglingNone ? await cancelled(other.id) : undefined;
    const aLine = {
      description: PLAIN,
      productId: plain.id,
      orderItemId: o.broken ? null : (deadA?.id ?? lineA.id),
      qty: billedQty,
      unitPrice: 10,
      subtotal: billedQty * 10,
      tenantId,
    };
    const invItems: any[] = [aLine];
    if (o.unlinkedBoxed)
      invItems.push({
        description: BOXED,
        productId: boxed.id,
        orderItemId: null,
        qty: 30,
        boxes: 2,
        pieces: 6,
        unitsPerBox: 12,
        unitPrice: 24,
        subtotal: 60,
        tenantId,
      });
    if (o.duplicate || o.ambiguousUnlinked)
      invItems.push({ ...aLine, orderItemId: null, qty: 2, subtotal: 20 });
    if (o.unlinkedOther)
      invItems.push({
        description: "Acme Other Item",
        productId: other.id,
        orderItemId: null,
        qty: 1,
        unitPrice: 5,
        subtotal: 5,
        tenantId,
      });
    if (deadOther)
      invItems.push({
        description: "Acme Other Item",
        productId: other.id,
        orderItemId: deadOther.id,
        qty: 1,
        unitPrice: 5,
        subtotal: 5,
        tenantId,
      });
    const invTotal = invItems.reduce((sum, it) => sum + it.subtotal, 0);
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-${slug}`,
        status: "SENT",
        issueDate: new Date("2026-11-21T12:00:00Z"),
        subtotal: invTotal,
        total: invTotal,
        dueDate: new Date("2026-12-21T12:00:00Z"),
        items: { create: invItems },
      } as any,
    });
    if (o.voidLinked && lineB)
      await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-VOID-${slug}`,
          status: "VOID",
          issueDate: new Date("2026-11-22T12:00:00Z"),
          subtotal: 60,
          total: 60,
          items: {
            create: [
              {
                description: BOXED,
                productId: boxed.id,
                orderItemId: lineB.id,
                qty: 30,
                unitPrice: 24,
                subtotal: 60,
                tenantId,
              },
            ],
          },
        } as any,
      });
    let extraNumber: string | undefined;
    if (o.extraInvoice) {
      extraNumber = `INV-EXTRA-${slug}`;
      await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: null,
          invoiceNumber: extraNumber,
          status: "SENT",
          issueDate: new Date(
            o.extraTie === "none" ? "2026-12-20T12:00:00Z" : "2026-11-25T12:00:00Z",
          ),
          notes: o.extraTie === "note" ? `for ${order.orderNumber}` : null,
          subtotal: o.extraInvoice,
          total: o.extraInvoice,
          items: {
            create: [
              {
                description: BOXED,
                productId: boxed.id,
                qty: o.extraInvoice === 60 ? 30 : 12,
                unitPrice: o.extraInvoice === 60 ? 24 : o.extraInvoice,
                subtotal: o.extraInvoice,
                tenantId,
              },
            ],
          },
        } as any,
      });
    }
    let cnNumber: string | undefined;
    if (o.creditNote) {
      cnNumber = `CN-${slug}`;
      await prisma.creditNote.create({
        data: {
          tenantId,
          customerId: customer.id,
          invoiceId: invoice.id,
          creditNoteNumber: cnNumber,
          amount: o.creditNote,
          reason: "price correction",
          status: "ISSUED",
          createdAt: new Date("2026-11-26T12:00:00Z"),
        } as any,
      });
    }
    return {
      tenantId,
      slug,
      orderId: order.id,
      invoiceId: invoice.id,
      orderNumber: order.orderNumber,
      extraNumber,
      cnNumber,
      customerId: customer.id,
      plainId: plain.id,
      boxedId: boxed.id,
    };
  }

  /** A second DELIVERED order for the same customer, shaped like R-1's (A billed and linked, boxed B unbilled). */
  async function twin(s: Awaited<ReturnType<typeof seed>>) {
    const order = await prisma.order.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderNumber: `ORD-TWIN-${s.slug}`,
        status: "DELIVERED",
        orderDate: new Date("2026-11-20T12:00:00Z"),
        deliveredAt: new Date("2026-11-21T12:00:00Z"),
        subtotal: 80,
        total: 80,
      } as any,
    });
    const a = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: s.plainId,
        qty: 2,
        deliveredQty: 2,
        invoicedQty: 2,
        unitPrice: 10,
        subtotal: 20,
        status: "CONFIRMED",
        tenantId: s.tenantId,
      } as any,
    });
    await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: s.boxedId,
        qty: 30,
        deliveredQty: 30,
        invoicedQty: 0,
        unitPrice: 24,
        subtotal: 60,
        boxes: 2,
        pieces: 6,
        unitsPerBox: 12,
        status: "CONFIRMED",
        tenantId: s.tenantId,
      } as any,
    });
    await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderId: order.id,
        invoiceNumber: `INV-TWIN-${s.slug}`,
        status: "SENT",
        issueDate: new Date("2026-11-21T12:00:00Z"),
        subtotal: 20,
        total: 20,
        dueDate: new Date("2026-12-21T12:00:00Z"),
        items: {
          create: [
            {
              description: PLAIN,
              productId: s.plainId,
              orderItemId: a.id,
              qty: 2,
              unitPrice: 10,
              subtotal: 20,
              tenantId: s.tenantId,
            },
          ],
        },
      } as any,
    });
    return { tenantId: s.tenantId, orderId: order.id, orderNumber: order.orderNumber };
  }

  /** Spawn the script on the finder-shaped file for these seeds; returns its process result and the files it wrote. */
  function report(seeds: Array<{ tenantId: string; orderId: string }>, extra: string[] = []) {
    const dir = fs.mkdtempSync(path.join(scratch, "case-"));
    const finder = path.join(dir, "finder.json");
    fs.writeFileSync(
      finder,
      JSON.stringify({
        list: seeds.map((s) => ({
          tenantId: s.tenantId,
          orderId: s.orderId,
          orderStatus: "DELIVERED",
          reasons: [],
          invoices: [],
        })),
      }),
    );
    const out = path.join(dir, "local-assets", "reports");
    const res = spawnSync(
      process.execPath,
      [SCRIPT, `--orders-from=${finder}`, `--out=${out}`, `--web-base=${WEB}`, ...extra],
      {
        encoding: "utf8",
        cwd: API_DIR,
        env: { ...process.env, REPORT_DATABASE_URL: process.env.DATABASE_URL },
      },
    );
    const read = (name: string) => fs.readFileSync(path.join(out, name), "utf8");
    return { res, out, read, files: fs.existsSync(out) ? fs.readdirSync(out) : [], finder };
  }

  it("R-1: an under-billed DELIVERED order with no workaround: MONEY GAP STANDS, the exact amount on the boxed line", async () => {
    const s = await seed();
    const r = report([s]);
    expect(r.res.status).toBe(0);
    const md = r.read(`${s.slug}.md`);
    expect(md).toContain("MONEY GAP STANDS");
    expect(md).toContain("$60.00 under-billed");
    expect(md).toContain(BOXED);
    expect(md).toContain("2 boxes and 6 pieces");
    expect(md).toContain(`${WEB}/orders/${s.orderId}`);
    expect(md).toContain(`${WEB}/invoices/${s.invoiceId}`);
    expect(md).toContain(s.orderNumber);
    expect(md).toContain(`INV-${s.slug}`);
    expect(md).toMatch(/Pat Acme/);
    expect(md).toMatch(/555-0100/);
    expect(md).toMatch(/admin-.*@example\.invalid/);
    expect(md).toMatch(/None found/);
  });

  it("R-2: an extra invoice TIED to the order (it names the order, or carries exactly the missing quantity) bills the gap: LOOKS FIXED BY A WORKAROUND, and the invoice is named", async () => {
    for (const extraTie of ["note", "qty"] as const) {
      const s = await seed({ extraInvoice: 60, extraTie });
      const md = report([s]).read(`${s.slug}.md`);
      expect(md).toContain("LOOKS FIXED BY A WORKAROUND");
      expect(md).toContain(s.extraNumber!);
      expect(md).not.toContain("MONEY GAP STANDS");
      // A tie by date and quantity alone carries the label; a tie by notes naming the order does not.
      const label = "tied by date and quantity only, confirm with the business";
      if (extraTie === "qty") expect(md).toContain(label);
      else expect(md).not.toContain(label);
    }
  });

  it("R-2c: one manual invoice counts against at most ONE order; tied to two, it counts for none and both orders are NEEDS A LOOK", async () => {
    const a = await seed({ extraInvoice: 60, extraTie: "qty" });
    const b = await twin(a);
    const r = report([a, b]);
    const md = r.read(`${a.slug}.md`);
    expect(md.match(/— NEEDS A LOOK/g)).toHaveLength(2);
    expect(md).not.toContain("LOOKS FIXED BY A WORKAROUND");
    expect(md).toContain(`also to order(s) ${b.orderNumber}`);
    expect(md).toContain(`also to order(s) ${a.orderNumber}`);
    expect(md).toContain(a.extraNumber!);
    expect(md).toContain("counts for none");
    expect(raiseList(md)).toContain("None");
    // Alone, the same invoice does tie to the one order.
    const solo = await seed({ extraInvoice: 60, extraTie: "qty" });
    expect(report([solo]).read(`${solo.slug}.md`)).toContain("LOOKS FIXED BY A WORKAROUND");
  });

  it("R-2b: an extra invoice with the same product that nothing ties to the order is NEEDS A LOOK, never LOOKS FIXED", async () => {
    // A regular counter buyer of the same product: far from delivery (none), or near but not the missing quantity or amount.
    for (const [extraInvoice, extraTie] of [
      [60, "none"],
      [25, "qty"],
    ] as const) {
      const s = await seed({ extraInvoice, extraTie });
      const md = report([s]).read(`${s.slug}.md`);
      expect(md).toContain("NEEDS A LOOK");
      expect(md).not.toContain("LOOKS FIXED BY A WORKAROUND");
      expect(md).toContain("nothing ties it to this order");
      expect(md).toContain("possibly related");
      expect(md).toContain(s.extraNumber!);
      // F3: the order is to check; no amount reaches the raise list.
      expect(raiseList(md)).toContain("None");
      expect(md).toContain("- To check");
    }
  });

  it("R-3: a partial workaround: PARTLY OFFSET, with the net still open", async () => {
    const s = await seed({ extraInvoice: 25, extraTie: "note" });
    const md = report([s]).read(`${s.slug}.md`);
    expect(md).toContain("PARTLY OFFSET");
    expect(md).toContain(s.extraNumber!);
    expect(md).toContain("net still open $35.00");
  });

  it("R-4: an over-billed order is a negative gap, and the credit note that offsets it is found", async () => {
    const s = await seed({ overBilled: true, creditNote: 10 });
    const md = report([s]).read(`${s.slug}.md`);
    expect(md).toContain("-$10.00");
    expect(md).toContain("over-billed");
    expect(md).toContain(s.cnNumber!);
    expect(md).toContain("price correction");
    expect(md).toContain("LOOKS FIXED BY A WORKAROUND");
  });

  it("R-4b: over-billed with no credit note: MONEY GAP STANDS as $10.00 over-billed", async () => {
    const s = await seed({ overBilled: true });
    const md = report([s]).read(`${s.slug}.md`);
    expect(md).toContain("MONEY GAP STANDS");
    expect(md).toContain("$10.00 over-billed");
  });

  it("R-5: a broken link with equal money is BOOKKEEPING ONLY and says what is broken", async () => {
    const s = await seed({ broken: true });
    const md = report([s]).read(`${s.slug}.md`);
    expect(md).toContain("BOOKKEEPING ONLY");
    expect(md).toMatch(/not linked to (its|an) order line/);
    expect(md).not.toContain("MONEY GAP STANDS");
  });

  it("R-8: goods billed on an UNLINKED line give no gap, though the finder code says unbilled", async () => {
    const s = await seed({ unlinkedBoxed: true });
    const md = report([s]).read(`${s.slug}.md`);
    expect(md).toContain("BOOKKEEPING ONLY");
    expect(md).not.toContain("MONEY GAP STANDS");
    // Codes said / after pairing: the codes read $60.00 unbilled on linked lines only; after pairing there is no gap.
    expect(md).toMatch(
      /Codes said:\*\* .*DELIVERED_UNBILLED.*reads \$60\.00 under-billed on linked lines only/,
    );
    expect(md).toContain("After pairing:** BOOKKEEPING ONLY");
    expect(md).toContain("paired to an order line in memory");
  });

  it("R-9: an unlinked line that pairs to two order lines gives NEEDS A LOOK, no amount, both candidates shown", async () => {
    const s = await seed({ ambiguousUnlinked: true });
    const md = report([s]).read(`${s.slug}.md`);
    expect(md).toContain("NEEDS A LOOK");
    expect(md).toContain("no amount stated");
    expect(md).toContain("pairs to 2 order lines");
    expect(md).not.toContain("MONEY GAP STANDS");
    expect(noCodesLine(md)).not.toMatch(NO_AMOUNT);
    expect(md).toContain("not stated");
    // F3: it is listed under "To check" with the reason, and carries no amount into the raise list or any total.
    expect(raiseList(md)).toContain("None");
    expect(md).toContain("- To check");
    expect(md).toContain("Total under-billed (net of workarounds): $0.00");
  });

  it("R-9: an unlinked line that pairs to no order line gives NEEDS A LOOK with no amount", async () => {
    const s = await seed({ unlinkedOther: true });
    const md = report([s]).read(`${s.slug}.md`);
    expect(md).toContain("NEEDS A LOOK");
    expect(md).toContain("pairs to no live order line");
    expect(noCodesLine(md)).not.toMatch(NO_AMOUNT);
    expect(report([s]).read("INDEX.md")).toContain("NEEDS A LOOK: 1");
  });

  it("R-10: a dangling link to a cancelled line is re-paired to the one live line; with no live candidate it needs a look", async () => {
    const paired = await seed({ dangling: true });
    const md = report([paired]).read(`${paired.slug}.md`);
    expect(md).toContain("BOOKKEEPING ONLY");
    expect(md).toContain("its link points at a cancelled or missing line");
    const none = await seed({ danglingNone: true });
    const md2 = report([none]).read(`${none.slug}.md`);
    expect(md2).toContain("NEEDS A LOOK");
    expect(md2).toContain("pairs to no live order line");
    expect(noCodesLine(md2)).not.toMatch(NO_AMOUNT);
  });

  it("R-11: an unlinked line for goods a linked line already bills in full is a duplicate charge, shown as over-billed", async () => {
    const s = await seed({ duplicate: true });
    const md = report([s]).read(`${s.slug}.md`);
    expect(md).toContain("MONEY GAP STANDS");
    expect(md).toContain("$20.00 over-billed");
    expect(md).toContain("DUPLICATE");
    expect(md).not.toContain("BOOKKEEPING ONLY");
  });

  it("R-11b: a duplicate on line A plus an unbilled line B shows BOTH amounts, never netted to nothing", async () => {
    const s = await seed({ duplicate: true, duplicateWithB: true });
    const md = report([s]).read(`${s.slug}.md`);
    expect(md).toContain("MONEY GAP STANDS");
    expect(md).not.toContain("BOOKKEEPING ONLY");
    expect(md).toContain("MONEY GAP STANDS (MIXED): under $60.00, over $20.00");
    expect(md).toContain("never netted");
    // Under and over are totalled apart, with the net only as a third figure.
    expect(md).toContain("Total under-billed (net of workarounds): $60.00");
    expect(md).toContain("Total over-billed (net of workarounds): $20.00");
    expect(md).toContain("Net, as a third figure only");
    const idx = report([s]).read("INDEX.md");
    expect(idx).toContain("Under-billed");
    expect(idx).toContain("$60.00");
    expect(idx).toContain("$20.00");
    const raise = raiseList(md);
    expect(raise).toContain("raise an invoice for $60.00");
    expect(raise).toContain("credit note of $20.00");
  });

  it("R-13: a VOID invoice never counts, in either direction", async () => {
    const s = await seed({ voidLinked: true });
    const md = report([s]).read(`${s.slug}.md`);
    expect(md).toContain("MONEY GAP STANDS");
    expect(md).toContain("$60.00 under-billed");
    expect(md).toContain("VOID (not counted)");
  });

  it("writes one file per business and an INDEX, and prints only counts and paths", async () => {
    const a = await seed();
    const b = await seed({ extraInvoice: 60 });
    const r = report([a, b]);
    expect(r.res.status).toBe(0);
    expect(r.files.sort()).toEqual(["INDEX.md", `${a.slug}.md`, `${b.slug}.md`].sort());
    const idx = r.read("INDEX.md");
    expect(idx).toContain(path.basename(r.finder));
    expect(idx).toContain(a.slug);
    expect(idx).toContain("MONEY GAP STANDS");
    expect(idx).toContain("LOOKS FIXED BY A WORKAROUND");
    expect(idx).toMatch(/were not changed/);
    expect(idx).toMatch(/\/admin\/tenants/);
    // Nothing but counts and paths on stdout: no business, customer, number or amount.
    for (const secret of [SHOP, BUYER, BOXED, a.orderNumber, "$60.00"])
      expect(r.res.stdout).not.toContain(secret);
    expect(r.res.stdout).toMatch(/2 business/);
  });

  it("--tenant keeps only that business, and an order named under the wrong tenant is not read", async () => {
    const a = await seed();
    const b = await seed();
    const only = report([a, b], [`--tenant=${a.tenantId}`]);
    expect(only.files.sort()).toEqual(["INDEX.md", `${a.slug}.md`].sort());
    const crossed = report([{ tenantId: a.tenantId, orderId: b.orderId }]);
    expect(crossed.res.status).toBe(0);
    expect(crossed.read(`${a.slug}.md`)).toMatch(/not found in this business/);
    expect(crossed.read(`${a.slug}.md`)).not.toContain(b.orderNumber);
  });

  it("leaves every row as it found it", async () => {
    const s = await seed({ extraInvoice: 25, creditNote: 5 });
    const snap = async () =>
      JSON.stringify([
        await prisma.invoice.findMany({ where: { tenantId: s.tenantId }, orderBy: { id: "asc" } }),
        await prisma.orderItem.findMany({
          where: { order: { tenantId: s.tenantId } },
          orderBy: { id: "asc" },
        }),
        await prisma.invoiceItem.findMany({
          where: { invoice: { tenantId: s.tenantId } },
          orderBy: { id: "asc" },
        }),
        await prisma.creditNote.findMany({
          where: { tenantId: s.tenantId },
          orderBy: { id: "asc" },
        }),
      ]);
    const before = await snap();
    expect(report([s]).res.status).toBe(0);
    expect(await snap()).toBe(before);
  });
});
