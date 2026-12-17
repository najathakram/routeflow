/**
 * B1659 F2 (panel brief lens-0710, F-4 / F-T5; real Postgres): after a void or a delete of an order-linked invoice, the
 * order's `invoicedQty` equals what the REMAINING live (non-VOID) invoices bill on each live line, by C1's ONE pairing
 * rule (`pairOf`). The old release looked only at the voided invoice's own lines and matched by link or product, so a
 * line that C1 pairs by NAME (a custom line, no product, no link) was never released and its qty stayed "invoiced" with
 * no live invoice behind it: the remainder could not be billed again.
 *
 *   F-T5a  void a SENT invoice that carries an unlinked custom line: the custom order line is released (0), the line the
 *          other live invoice bills keeps its qty.
 *   F-T5b  delete a DRAFT that carries the same unlinked custom line: same result.
 *   F-T5c  control: voiding the OTHER invoice (the linked one) releases only its line; the unlinked custom line is
 *          still billed by the remaining invoice and keeps its qty.
 *   F-T5d  void never refuses: a drifted counter (a line holding MORE than the invoices bill) is repaired by the void,
 *          not refused.
 *
 *
 * lens-1556 (the SA ruling on the readers' D1 and D2; each red on 959e79a441):
 *   F2-T1  AMBIGUOUS lines keep what a live invoice bills (void and delete): two live lines of one product, a remaining
 *          invoice billing both UNLINKED, the voided invoice billing only a custom line: {L1 6, L2 4, C 0}, not {0,0,0}.
 *   F2-T2  the money path: with that seed plus a voided V linked to L1, unvoid V is refused OTHER_INVOICE (L1 unchanged).
 *   F2-T3  a custom line paired by name: void B, bill the remainder, unvoid B is refused OTHER_INVOICE (no double bill).
 *   F2-T4  void then unvoid with nothing between: the custom line is 3 again (the re-claim pairs it by name).
 *   F2-T5  concurrent voids give exact derived counters (the oracle the unit test lost): (a) one invoice twice, (b) two.
 *   plus guards: a fee-only line is never attributed; an unambiguous order equals its derived values after a void.
 *
 * Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-b1659f2-<run>` slug approved by
 * `assertTestTenant`. Dummy data only.
 */
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { InvoicesService } from "./invoices.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("B1659 F2: void and delete re-derive the order's invoicedQty (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    // Object.create bypasses Nest DI (the invoice-void-audit.db.spec.ts pattern): prisma is the REAL connected service,
    // so each method runs its real transaction. Unknown collaborators answer any method with a no-op.
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const creditNotes = new CreditNotesService(
      prisma,
      anyMethod as any,
      anyMethod as any,
      { syncInvoiceCommissionSafe: async () => undefined } as any,
      anyMethod as any,
    );
    invoices = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes,
      // the unvoid re-books the regulated ledger and reads `amendedPeriod` back; every other call is a no-op
      ledger: {
        reverseInvoiceEntries: jest.fn().mockResolvedValue(undefined),
        writeSaleEntries: jest.fn().mockResolvedValue(undefined),
        settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
      },
      gateway: anyMethod,
      commissionEngine: anyMethod,
      sellingRestrictions: anyMethod,
      logger: new Logger("b1659f2-invoices"),
    });
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /**
   * One throwaway tenant: a DELIVERED order with a product line L1 (qty 10) and a custom line C ("Setup fee", qty 3, no
   * product). Invoice A bills L1 x 6, linked. Invoice B (`bStatus`) bills C x 3 with NO link and no product: the shape
   * C1's pairing attributes to C by name. The counters are what C1 derives: L1 6, C 3.
   */
  async function seed(label: string, bStatus: "SENT" | "DRAFT", counters = { l1: 6, c: 3 }) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-b1659f2-${RUN}-${seq}-${label}`,
      "invoice-void-delete-invoicedqty.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1659F2 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "TENANT_ADMIN", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: `P ${slug}`, unit: "each", pricePerUnit: 10, currentStock: 50 },
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-B1659F2-${RUN}-${seq}`,
        status: "DELIVERED",
        subtotal: 130,
        tax: 0,
        total: 130,
      } as any,
    });
    const l1 = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        qty: 10,
        deliveredQty: 10,
        invoicedQty: counters.l1,
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    const custom = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: null,
        name: "Setup fee",
        qty: 3,
        deliveredQty: 3,
        invoicedQty: counters.c,
        unitPrice: 10,
        subtotal: 30,
      } as any,
    });
    const mk = async (n: string, status: "SENT" | "DRAFT", total: number) =>
      prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-B1659F2-${RUN}-${seq}-${n}`,
          status,
          subtotal: total,
          taxAmount: 0,
          total,
        },
      });
    const invA = await mk("A", "SENT", 60);
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invA.id,
        orderItemId: l1.id,
        productId: product.id,
        description: product.name,
        qty: 6,
        unitPrice: 10,
        subtotal: 60,
      },
    });
    const invB = await mk("B", bStatus, 30);
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invB.id,
        orderItemId: null, // lost its link: C1 pairs it to the custom line by name
        productId: null,
        description: "Setup fee",
        qty: 3,
        unitPrice: 10,
        subtotal: 30,
      },
    });
    const jwt = {
      sub: user.id,
      username: slug,
      role: "TENANT_ADMIN" as any,
      status: "ACTIVE" as any,
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    return { tenantId, orderId: order.id, l1: l1.id, c: custom.id, invA, invB, jwt };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  const counters = async (s: Seed) => ({
    l1: Number(
      (await prisma.orderItem.findUniqueOrThrow({ where: { id: s.l1 } })).invoicedQty ?? 0,
    ),
    c: Number((await prisma.orderItem.findUniqueOrThrow({ where: { id: s.c } })).invoicedQty ?? 0),
  });
  const voidIt = (s: Seed, id: string) =>
    tenantCtx.run(s.tenantId, () => invoices.voidInvoice(id, s.jwt as any, {} as any));

  it("F-T5a: voiding a SENT invoice that carries an unlinked order-like line leaves invoicedQty equal to what the remaining live invoices bill", async () => {
    const s = await seed("void", "SENT");
    await voidIt(s, s.invB.id);
    // Wrong value on master: { l1: 6, c: 3 }, the custom line stays "invoiced" with no live invoice behind it.
    expect(await counters(s)).toEqual({ l1: 6, c: 0 });
  });

  it("F-T5b: deleting a DRAFT that carries an unlinked order-like line leaves invoicedQty equal to what the remaining live invoices bill", async () => {
    const s = await seed("delete", "DRAFT");
    await tenantCtx.run(s.tenantId, () => invoices.deleteInvoice(s.invB.id, s.jwt as any));
    expect(await prisma.invoice.findUnique({ where: { id: s.invB.id } })).toBeNull();
    expect(await counters(s)).toEqual({ l1: 6, c: 0 });
  });

  it("F-T5c control: voiding the linked invoice releases only its own line; the unlinked line is still billed by the other one", async () => {
    const s = await seed("control", "SENT");
    await voidIt(s, s.invA.id);
    expect(await counters(s)).toEqual({ l1: 0, c: 3 });
  });

  it("F-T5d never a refusal: a drifted counter (more than the live invoices bill) is repaired by the void", async () => {
    const s = await seed("drift", "SENT", { l1: 9, c: 3 }); // L1 holds 9, invoice A bills 6
    await voidIt(s, s.invB.id);
    expect(await counters(s)).toEqual({ l1: 6, c: 0 });
  });

  // ---- lens-1556: ambiguous groups, the unvoid re-claim, concurrent voids --------------------------------------------

  type Spec = {
    lines: Record<string, { product?: "P"; name?: string; qty: number; invoicedQty: number }>;
    invoices: Record<
      string,
      {
        status: "SENT" | "DRAFT" | "VOID";
        items: Array<{ line?: string; product?: "P"; description: string; qty: number }>;
      }
    >;
  };
  /** One throwaway tenant, one DELIVERED order, the named lines and invoices (an item with `line` is LINKED to it). */
  async function build(label: string, spec: Spec) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-b1659f2-${RUN}-${seq}-${label}`,
      "invoice-void-delete-invoicedqty.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1659F2 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "TENANT_ADMIN", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: `P ${slug}`, unit: "each", pricePerUnit: 10, currentStock: 50 },
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-B1659F2-${RUN}-${seq}`,
        status: "DELIVERED",
        subtotal: 100,
        tax: 0,
        total: 100,
      } as any,
    });
    const lineId: Record<string, string> = {};
    for (const [at, [key, l]] of Object.entries(spec.lines).entries())
      lineId[key] = (
        await prisma.orderItem.create({
          data: {
            tenantId,
            orderId: order.id,
            position: at, // a release walks position, createdAt, id: without it a same-ms tie leaves the id (random) to pick the "first" line
            productId: l.product ? product.id : null,
            name: l.product ? product.name : (l.name ?? key),
            qty: l.qty,
            deliveredQty: l.qty,
            invoicedQty: l.invoicedQty,
            unitPrice: 10,
            subtotal: l.qty * 10,
          } as any,
        })
      ).id;
    const invId: Record<string, string> = {};
    let n = 0;
    for (const [key, inv] of Object.entries(spec.invoices)) {
      n += 1;
      const total = inv.items.reduce((a, i) => a + i.qty * 10, 0);
      const row = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-B1659F2-${RUN}-${seq}-${n}`,
          status: inv.status,
          subtotal: total,
          taxAmount: 0,
          total,
        },
      });
      invId[key] = row.id;
      for (const i of inv.items)
        await prisma.invoiceItem.create({
          data: {
            tenantId,
            invoiceId: row.id,
            orderItemId: i.line ? lineId[i.line] : null,
            productId: i.product ? product.id : null,
            description: i.description,
            qty: i.qty,
            unitPrice: 10,
            subtotal: i.qty * 10,
          },
        });
    }
    const jwt = {
      sub: user.id,
      username: slug,
      role: "TENANT_ADMIN" as any,
      status: "ACTIVE" as any,
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    return { tenantId, lineId, invId, jwt };
  }
  type Built = Awaited<ReturnType<typeof build>>;
  const counts = async (b: Built) => {
    const out: Record<string, number> = {};
    for (const [k, id] of Object.entries(b.lineId))
      out[k] = Number(
        (await prisma.orderItem.findUniqueOrThrow({ where: { id } })).invoicedQty ?? 0,
      );
    return out;
  };
  const voidInv = (b: Built, key: string) =>
    tenantCtx.run(b.tenantId, () => invoices.voidInvoice(b.invId[key], b.jwt as any, {} as any));
  const unvoidInv = (b: Built, key: string) =>
    tenantCtx.run(b.tenantId, () => invoices.unvoidInvoice(b.invId[key], b.jwt as any));
  const deleteInv = (b: Built, key: string) =>
    tenantCtx.run(b.tenantId, () => invoices.deleteInvoice(b.invId[key], b.jwt as any));
  const statusOf = async (b: Built, key: string) =>
    (await prisma.invoice.findUniqueOrThrow({ where: { id: b.invId[key] } })).status;
  const refusedOtherInvoice = {
    status: 409,
    response: expect.objectContaining({ code: "ORDER_BILLING_CHANGED", reason: "OTHER_INVOICE" }),
  };

  /** R-1568's seed: two live lines of ONE product (L1 6 of 10, L2 4 of 4), a custom line C (3), and the invoices that bill them. */
  const ambiguousSpec = (bStatus: "SENT" | "DRAFT", withVoidedV = false): Spec => ({
    lines: {
      l1: { product: "P", qty: 10, invoicedQty: 6 },
      l2: { product: "P", qty: 4, invoicedQty: 4 },
      c: { name: "Setup fee", qty: 3, invoicedQty: 3 },
    },
    invoices: {
      // A bills both product lines UNLINKED (the lost-link shape): each pairs to two live lines, so it is ambiguous
      a: {
        status: "SENT",
        items: [
          { product: "P", description: "P", qty: 6 },
          { product: "P", description: "P", qty: 4 },
        ],
      },
      b: { status: bStatus, items: [{ description: "Setup fee", qty: 3 }] },
      ...(withVoidedV
        ? {
            v: {
              status: "VOID" as const,
              items: [{ line: "l1", product: "P" as const, description: "P", qty: 6 }],
            },
          }
        : {}),
    },
  });

  it("F2-T1: voiding an invoice keeps what an AMBIGUOUS remaining invoice bills ({l1 6, l2 4, c 0}, not {0,0,0})", async () => {
    const b = await build("t1-void", ambiguousSpec("SENT"));
    await voidInv(b, "b");
    // 959e79a441: { l1: 0, l2: 0, c: 0 }, so the 14 units invoice A still bills read as free. Merge-base: { 6, 4, 3 }.
    expect(await counts(b)).toEqual({ l1: 6, l2: 4, c: 0 });
  });

  it("F2-T1d: deleting a DRAFT gives the same values", async () => {
    const b = await build("t1-delete", ambiguousSpec("DRAFT"));
    await deleteInv(b, "b");
    expect(await counts(b)).toEqual({ l1: 6, l2: 4, c: 0 });
  });

  it("F2-T2: with the ambiguous counters kept, unvoiding V (linked to L1 for 6) is refused OTHER_INVOICE, never billed 12 of 10", async () => {
    const b = await build("t2", ambiguousSpec("SENT", true));
    await voidInv(b, "b");
    await expect(unvoidInv(b, "v")).rejects.toMatchObject(refusedOtherInvoice);
    expect(await statusOf(b, "v")).toBe("VOID");
    expect(await counts(b)).toEqual({ l1: 6, l2: 4, c: 0 }); // 959e79a441: V restored, L1 billed 12 of 10
  });

  const customSpec = (): Spec => ({
    lines: { x: { name: "Setup fee", qty: 3, invoicedQty: 3 } },
    invoices: { b: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] } },
  });

  it("F2-T3: void B, bill the remainder on X, then unvoid B is refused OTHER_INVOICE (X is never billed twice)", async () => {
    const b = await build("t3", customSpec());
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x: 0 });
    // the remainder: a new invoice D bills X 3, LINKED, and the order counts it (what createPartialFromOrder does)
    const d = await prisma.invoice.create({
      data: {
        tenantId: b.tenantId,
        customerId: (await prisma.invoice.findUniqueOrThrow({ where: { id: b.invId.b } }))
          .customerId,
        orderId: (await prisma.invoice.findUniqueOrThrow({ where: { id: b.invId.b } })).orderId,
        invoiceNumber: `INV-B1659F2-${RUN}-D-${seq}`,
        status: "SENT",
        subtotal: 30,
        taxAmount: 0,
        total: 30,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId: b.tenantId,
        invoiceId: d.id,
        orderItemId: b.lineId.x,
        description: "Setup fee",
        qty: 3,
        unitPrice: 10,
        subtotal: 30,
      },
    });
    await prisma.orderItem.update({ where: { id: b.lineId.x }, data: { invoicedQty: 3 } });
    await expect(unvoidInv(b, "b")).rejects.toMatchObject(refusedOtherInvoice);
    expect(await statusOf(b, "b")).toBe("VOID"); // 959e79a441: B restored, X billed by B and D
    expect(await counts(b)).toEqual({ x: 3 });
  });

  it("F2-T4: void then unvoid with nothing between: the custom line is 3 again", async () => {
    const b = await build("t4", customSpec());
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x: 0 });
    await unvoidInv(b, "b");
    expect(await statusOf(b, "b")).toBe("DRAFT");
    expect(await counts(b)).toEqual({ x: 3 }); // 959e79a441: 0 while B bills 3 again
  });

  const linkedSpec = (): Spec => ({
    lines: { l1: { product: "P", qty: 10, invoicedQty: 10 } },
    invoices: {
      a: { status: "SENT", items: [{ line: "l1", product: "P", description: "P", qty: 4 }] },
      b: { status: "SENT", items: [{ line: "l1", product: "P", description: "P", qty: 3 }] },
      c: { status: "SENT", items: [{ line: "l1", product: "P", description: "P", qty: 3 }] },
    },
  });

  it("F2-T5a: two concurrent voids of ONE invoice: one wins, the other is 409 already voided, the counter is exactly what is left", async () => {
    const b = await build("t5a", linkedSpec());
    const res = await Promise.allSettled([voidInv(b, "a"), voidInv(b, "a")]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = res.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409 });
    expect(await counts(b)).toEqual({ l1: 6 }); // b 3 + c 3
  });

  it("F2-T5b: concurrent voids of two invoices of one order: the counter is exactly what is left, nothing released twice", async () => {
    const b = await build("t5b", linkedSpec());
    const res = await Promise.allSettled([voidInv(b, "a"), voidInv(b, "b")]);
    expect(res.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await counts(b)).toEqual({ l1: 3 }); // c only
  });

  it("guard: a fee-only line (no link, no product, no matching custom line) is never attributed", async () => {
    const b = await build("fee", {
      lines: { l1: { product: "P", qty: 10, invoicedQty: 10 } },
      invoices: {
        a: {
          status: "SENT",
          items: [
            { line: "l1", product: "P", description: "P", qty: 6 },
            { description: "Delivery fee", qty: 1 },
          ],
        },
        b: { status: "SENT", items: [{ line: "l1", product: "P", description: "P", qty: 4 }] },
      },
    });
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ l1: 6 });
  });

  // ── R-1571 (#5066 at 9b61425b20): tests written BEFORE the ruling, each fix-agnostic ──────────────────────────────

  /** What createPartialFromOrder writes: bill each line's remaining (qty - invoicedQty) on a new invoice, LINKED, counter up. */
  async function billRemainder(b: Built) {
    const lines = await prisma.orderItem.findMany({
      where: { id: { in: Object.values(b.lineId) } },
    });
    const first = await prisma.invoice.findUniqueOrThrow({
      where: { id: Object.values(b.invId)[0] },
    });
    const todo = lines.filter((l) => Number(l.qty) - Number(l.invoicedQty ?? 0) > 0);
    if (!todo.length) return null;
    const total = todo.reduce((a, l) => a + (Number(l.qty) - Number(l.invoicedQty ?? 0)) * 10, 0);
    seq += 1;
    const d = await prisma.invoice.create({
      data: {
        tenantId: b.tenantId,
        customerId: first.customerId,
        orderId: first.orderId,
        invoiceNumber: `INV-B1659F2-${RUN}-R${seq}`,
        status: "SENT",
        subtotal: total,
        taxAmount: 0,
        total,
      },
    });
    for (const l of todo) {
      const rem = Number(l.qty) - Number(l.invoicedQty ?? 0);
      await prisma.invoiceItem.create({
        data: {
          tenantId: b.tenantId,
          invoiceId: d.id,
          orderItemId: l.id,
          productId: l.productId,
          description: l.name ?? "",
          qty: rem,
          unitPrice: 10,
          subtotal: rem * 10,
        },
      });
      await prisma.orderItem.update({ where: { id: l.id }, data: { invoicedQty: Number(l.qty) } });
    }
    return d.id;
  }
  /** What every live (non-VOID) invoice of the order bills, summed over the items whose description is `description`. */
  const billedLive = async (b: Built, description: string) =>
    (
      await prisma.invoiceItem.aggregate({
        _sum: { qty: true },
        where: {
          description,
          invoice: { tenantId: b.tenantId, status: { not: "VOID" } },
        },
      })
    )._sum.qty?.toNumber?.() ?? 0;

  const ownAmbiguousSpec = (): Spec => ({
    // R-1571 M1: two live custom lines of ONE name, so B's unlinked "Setup fee" pairs to both (ambiguous)
    lines: {
      x1: { name: "Setup fee", qty: 3, invoicedQty: 3 },
      x2: { name: "Setup fee", qty: 3, invoicedQty: 3 },
    },
    invoices: {
      a: { status: "SENT", items: [{ line: "x1", description: "Setup fee", qty: 3 }] },
      b: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] },
    },
  });

  it("P5 (R-1571 M1): void B, bill the remainder on X2, unvoid B is refused OTHER_INVOICE and 6 are billed, not 9", async () => {
    const b = await build("p5", ownAmbiguousSpec());
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 3, x2: 0 }); // X2 0 is the true value: no live invoice bills it
    await billRemainder(b); // bills X2 x3, linked
    expect(await counts(b)).toEqual({ x1: 3, x2: 3 });
    await expect(unvoidInv(b, "b")).rejects.toMatchObject(refusedOtherInvoice);
    expect(await statusOf(b, "b")).toBe("VOID"); // 9b61425b20: B restored, 9 of 6
    expect(await counts(b)).toEqual({ x1: 3, x2: 3 });
    expect(await billedLive(b, "Setup fee")).toBe(6);
  });

  /** A and B both bill "Setup fee" x3 UNLINKED: each is ambiguous against the two live custom lines X1 and X2. */
  const bothUnlinkedSpec = (lineQty = 3): Spec => ({
    lines: {
      x1: { name: "Setup fee", qty: lineQty, invoicedQty: lineQty },
      x2: { name: "Setup fee", qty: lineQty, invoicedQty: lineQty },
    },
    invoices: {
      a: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] },
      b: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] },
    },
  });

  it("P6: A and B both bill 'Setup fee' unlinked: void B releases it from the FIRST line ({x1 0, x2 3}), unvoid B takes it back ({3, 3})", async () => {
    const b = await build("p6", bothUnlinkedSpec());
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 0, x2: 3 }); // 9b61425b20: {3, 3}, so 6 counted while A bills 3
    await unvoidInv(b, "b");
    expect(await statusOf(b, "b")).toBe("DRAFT");
    expect(await counts(b)).toEqual({ x1: 3, x2: 3 });
  });

  it("P7 (m1): P6's shape on lines of 6 (so a second release would not clamp): void B, then deleting the VOID B changes no counter", async () => {
    const b = await build("p7", bothUnlinkedSpec(6));
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 3, x2: 6 });
    // W-1504 PR-6: a VOID invoice is kept, not deleted; the refusal releases nothing.
    await expect(deleteInv(b, "b")).rejects.toMatchObject({ status: 409 });
    expect(await counts(b)).toEqual({ x1: 3, x2: 6 });
  });

  /**
   * An ambiguous group: A bills P 5 UNLINKED (pairs to two live lines of P, so it is ambiguous and keeps both in the group).
   * W (and W2) bill l1 LINKED. The leaving invoice's own linked qty is released from l1 by the -1 plan: the one write that
   * is not idempotent, so a double release shows in the counter.
   */
  const groupSpec = (): Spec => ({
    lines: {
      l1: { product: "P", qty: 10, invoicedQty: 10 },
      l2: { product: "P", qty: 4, invoicedQty: 0 },
    },
    invoices: {
      a: { status: "SENT", items: [{ product: "P", description: "P", qty: 5 }] },
      w: { status: "SENT", items: [{ line: "l1", product: "P", description: "P", qty: 3 }] },
      w2: { status: "SENT", items: [{ line: "l1", product: "P", description: "P", qty: 2 }] },
    },
  });

  it("F2-T5c (R-1571 P6): two concurrent voids of ONE invoice on an ambiguous-group line release it once ({l1 7})", async () => {
    const b = await build("t5c-same", groupSpec());
    const res = await Promise.allSettled([voidInv(b, "w"), voidInv(b, "w")]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = res.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409 });
    expect(await counts(b)).toEqual({ l1: 7, l2: 0 }); // 10 - 3, once
  });

  it("F2-T5c (R-1571 P6): concurrent voids of two invoices on an ambiguous-group line release each once ({l1 5})", async () => {
    const b = await build("t5c-two", groupSpec());
    const res = await Promise.allSettled([voidInv(b, "w"), voidInv(b, "w2")]);
    expect(res.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await counts(b)).toEqual({ l1: 5, l2: 0 }); // 10 - 3 - 2
  });

  it("m1 (R-1571): deleting an already-VOID invoice in an ambiguous group releases nothing a second time ({l1 7})", async () => {
    const b = await build("m1-delete-void", groupSpec());
    await voidInv(b, "w");
    expect(await counts(b)).toEqual({ l1: 7, l2: 0 });
    // W-1504 PR-6: a VOID invoice is kept, not deleted; the refusal releases nothing (9b61425b20 released it twice: {l1 4}).
    await expect(deleteInv(b, "w")).rejects.toMatchObject({ status: 409 });
    expect(await counts(b)).toEqual({ l1: 7, l2: 0 });
  });

  // ── lens-1643 (R-1643, F2-pick): an own-ambiguous line claims and releases by ROOM, not by position ─────────────────

  const settingUp = (qty = 3, invoicedQty = 3) => ({ name: "Setup fee", qty, invoicedQty });
  const same = async (b: Built) => Number(await billedLive(b, "Setup fee")); // what every live invoice bills on the custom lines

  it("Q1 (R-1574 M1): A linked to X1, B unlinked: void B gives {3, 0}, unvoid B is OK at {3, 3}, 6 of 6", async () => {
    const b = await build("q1", {
      lines: { x1: settingUp(), x2: settingUp() },
      invoices: {
        a: { status: "SENT", items: [{ line: "x1", description: "Setup fee", qty: 3 }] },
        b: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] },
      },
    });
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 3, x2: 0 });
    await unvoidInv(b, "b"); // 249d9d6d4e: refused OTHER_INVOICE (it claimed the FULL first line)
    expect(await statusOf(b, "b")).toBe("DRAFT");
    expect(await counts(b)).toEqual({ x1: 3, x2: 3 });
    expect(await same(b)).toBe(6);
  });

  it("Q2: three lines, A on X1 and A' on X2, B unlinked: void B gives {3, 3, 0}, unvoid B is OK at {3, 3, 3}, 9 of 9", async () => {
    const b = await build("q2", {
      lines: { x1: settingUp(), x2: settingUp(), x3: settingUp() },
      invoices: {
        a: { status: "SENT", items: [{ line: "x1", description: "Setup fee", qty: 3 }] },
        a2: { status: "SENT", items: [{ line: "x2", description: "Setup fee", qty: 3 }] },
        b: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] },
      },
    });
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 3, x2: 3, x3: 0 });
    await unvoidInv(b, "b");
    expect(await statusOf(b, "b")).toBe("DRAFT");
    expect(await counts(b)).toEqual({ x1: 3, x2: 3, x3: 3 });
    expect(await same(b)).toBe(9);
  });

  it("Q3 (product): L1 6 and L2 4, A linked to L1, B unlinked P x4: void B gives {6, 0}, unvoid B lands on L2: {6, 4}", async () => {
    const b = await build("q3", {
      lines: {
        l1: { product: "P", qty: 6, invoicedQty: 6 },
        l2: { product: "P", qty: 4, invoicedQty: 4 },
      },
      invoices: {
        a: { status: "SENT", items: [{ line: "l1", product: "P", description: "P", qty: 6 }] },
        b: { status: "SENT", items: [{ product: "P", description: "P", qty: 4 }] },
      },
    });
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ l1: 6, l2: 0 });
    await unvoidInv(b, "b"); // 249d9d6d4e: refused OTHER_INVOICE (the product fallback took the first line, which is full)
    expect(await statusOf(b, "b")).toBe("DRAFT");
    expect(await counts(b)).toEqual({ l1: 6, l2: 4 });
  });

  it("Q4 (release floor, R-1575 m2): a release never takes a line below what a live invoice bills on it by link", async () => {
    const b = await build("q4", {
      lines: { x1: settingUp(3, 3), x2: settingUp(6, 6) },
      invoices: {
        a: { status: "SENT", items: [{ line: "x1", description: "Setup fee", qty: 3 }] },
        b: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] },
        c: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] },
        v: { status: "VOID", items: [{ line: "x1", description: "Setup fee", qty: 3 }] },
      },
    });
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 3, x2: 3 }); // 249d9d6d4e: {0, 6}
    await expect(unvoidInv(b, "v")).rejects.toMatchObject(refusedOtherInvoice);
    expect(await statusOf(b, "v")).toBe("VOID");
    expect(await counts(b)).toEqual({ x1: 3, x2: 3 });
  });

  it("Q5 (release by room): A, B and D each bill 'Setup fee' x2 unlinked: void D gives {1, 3}, void B gives {1, 1}", async () => {
    const two = [{ description: "Setup fee", qty: 2 }];
    const b = await build("q5", {
      lines: { x1: settingUp(), x2: settingUp() },
      invoices: {
        a: { status: "SENT", items: two },
        b: { status: "SENT", items: two },
        d: { status: "SENT", items: two },
      },
    });
    await voidInv(b, "d");
    expect(await counts(b)).toEqual({ x1: 1, x2: 3 });
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 1, x2: 1 }); // 249d9d6d4e: {0, 3}, 3 counted against 2 billed
  });

  it("Q6 (R-1579 M1): with no line having room, a release never writes a linked line below what a live invoice bills on it", async () => {
    const b = await build("q6", {
      lines: { x1: settingUp(3, 3), x2: settingUp(6, 0) }, // X2 at 0: hand-added lines, no writer counts the unlinked bills
      invoices: {
        a: { status: "SENT", items: [{ line: "x1", description: "Setup fee", qty: 3 }] },
        c: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] },
        b: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] },
        v: { status: "VOID", items: [{ line: "x1", description: "Setup fee", qty: 3 }] },
      },
    });
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 3, x2: 0 }); // 1e2d8ece34: {0, 0}, the fallback released X1 below A's 3
    await expect(unvoidInv(b, "v")).rejects.toMatchObject(refusedOtherInvoice);
    expect(await statusOf(b, "v")).toBe("VOID");
    await unvoidInv(b, "b");
    expect(await statusOf(b, "b")).toBe("DRAFT");
    expect(await counts(b)).toEqual({ x1: 3, x2: 3 });
    expect(await same(b)).toBe(9);
  });

  it("Q6b (R-1579 M1, delete path): deleting the SENT B writes no linked line below what a live invoice bills on it", async () => {
    const b = await build("q6b", {
      lines: { x1: settingUp(3, 3), x2: settingUp(6, 0) },
      invoices: {
        a: { status: "SENT", items: [{ line: "x1", description: "Setup fee", qty: 3 }] },
        c: { status: "SENT", items: [{ description: "Setup fee", qty: 3 }] },
        b: { status: "DRAFT", items: [{ description: "Setup fee", qty: 3 }] }, // W-1504 PR-6: only a DRAFT is deleted
      },
    });
    await deleteInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 3, x2: 0 }); // 1e2d8ece34: {0, 0}, the fallback released X1 below A's 3
  });

  // ── lens-1645 (R-1645, F2-pick amendment 1): a claim no single line fits splits across the group ───────────────────

  it("Q7 (R-1577 SPLIT): X1 and X2 of 3, B unlinked x4, counters {3, 1}: void B gives {0, 0}, unvoid B is OK at {3, 1}, 4 of 6", async () => {
    const b = await build("q7", {
      lines: { x1: settingUp(3, 3), x2: settingUp(3, 1) },
      invoices: { b: { status: "SENT", items: [{ description: "Setup fee", qty: 4 }] } },
    });
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 0, x2: 0 });
    await unvoidInv(b, "b"); // 1e2d8ece34: refused LINE_REDUCED (the whole 4 on X1 of 3)
    expect(await statusOf(b, "b")).toBe("DRAFT");
    expect(await counts(b)).toEqual({ x1: 3, x2: 1 });
    expect(await same(b)).toBe(4);
  });

  it("Q8: Q7 plus A unlinked x2 on the same name: void B, then unvoid B is OK, 6 of 6, no counter above its line", async () => {
    const b = await build("q8", {
      lines: { x1: settingUp(3, 3), x2: settingUp(3, 3) },
      invoices: {
        a: { status: "SENT", items: [{ description: "Setup fee", qty: 2 }] },
        b: { status: "SENT", items: [{ description: "Setup fee", qty: 4 }] },
      },
    });
    await voidInv(b, "b");
    const mid = await counts(b);
    expect(mid.x1 + mid.x2).toBe(2); // 6 less B's 4
    await unvoidInv(b, "b");
    expect(await statusOf(b, "b")).toBe("DRAFT");
    const after = await counts(b);
    expect(after.x1 + after.x2).toBe(6);
    expect(after.x1).toBeLessThanOrEqual(3);
    expect(after.x2).toBeLessThanOrEqual(3);
    expect(await same(b)).toBe(6);
  });

  it("Q9 (R-1579 m1): a linked invoice of 1 on each line, B unlinked x4: void B gives {1, 1}, unvoid B is OK at {3, 3}, 6 of 6", async () => {
    const b = await build("q9", {
      lines: { x1: settingUp(3, 3), x2: settingUp(3, 3) },
      invoices: {
        a: { status: "SENT", items: [{ line: "x1", description: "Setup fee", qty: 1 }] },
        a2: { status: "SENT", items: [{ line: "x2", description: "Setup fee", qty: 1 }] },
        b: { status: "SENT", items: [{ description: "Setup fee", qty: 4 }] },
      },
    });
    await voidInv(b, "b");
    expect(await counts(b)).toEqual({ x1: 1, x2: 1 });
    await unvoidInv(b, "b"); // 1e2d8ece34: refused OTHER_INVOICE
    expect(await statusOf(b, "b")).toBe("DRAFT");
    expect(await counts(b)).toEqual({ x1: 3, x2: 3 });
    expect(await same(b)).toBe(6);
  });

  it("Q10 (guard): a real over-bill still fails closed: C linked X1 x3 and X2 x1, unvoid the VOID B x4 is REFUSED OTHER_INVOICE", async () => {
    const b = await build("q10", {
      lines: { x1: settingUp(3, 3), x2: settingUp(3, 1) },
      invoices: {
        c: {
          status: "SENT",
          items: [
            { line: "x1", description: "Setup fee", qty: 3 },
            { line: "x2", description: "Setup fee", qty: 1 },
          ],
        },
        b: { status: "VOID", items: [{ description: "Setup fee", qty: 4 }] },
      },
    });
    await expect(unvoidInv(b, "b")).rejects.toMatchObject(refusedOtherInvoice);
    expect(await statusOf(b, "b")).toBe("VOID");
    expect(await counts(b)).toEqual({ x1: 3, x2: 1 });
  });
});
