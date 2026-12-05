/**
 * B1659 (panel quick-1906), real Postgres: how `apps/api/scripts/repair-b1659-links.mjs` behaves end to end, run as a
 * child process against the lane database (needs `npm run build -w packages/pricing -w packages/scanning` and
 * `npm run build -w apps/api`: the CLI loads the compiled writers from dist). Rows R1-R7 of the ruling, plus R2's
 * repair half (the money list of R2/R8 is a separate script). Throwaway `qa-b1659rl-*` tenants only, dummy figures;
 * no live tenant, no client data.
 *
 *   R2  an exact pair on a PAID invoice of a DELIVERED order: linked, counter raised, no finding left
 *   R5  that PAID invoice is byte-for-byte the same afterwards (row, send-state fingerprint)
 *   R1  a renamed custom line billed 10 with its counter at 10: NONE, nothing written, the counter stays 10
 *   R3  one PAIR plus one QTY_DIFF line: PARTIAL, nothing written
 *   R4  an invoice line edited between plan and apply: the re-verify skips the order
 *   R6  a write that would lower a counter (a line billed on a batch invoice): rolled back, listed
 *   R7  --apply without --confirm-plan, --guard-sha, the backup flag, or with a wrong sha: nothing written, non-zero
 *   R8  a PAID invoice whose payments do not match its total: held (PAYMENT_MISMATCH), nothing written
 *   RU-1..RU-4 (R-1710 part 2, --accept-unbilled): a listed order whose only residual is an unbilled gap is
 *       REPAIR_UNBILLED; the split then bills exactly the gap; a QTY_DIFF line or an unflagged / foreign id never widens it
 *       (RU-5, the after-state rollback, is pinned on the pure highOutcome in the script spec)
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Test } from "@nestjs/testing";
import type { InjectionToken, Provider } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { orderInvoiceMismatch } from "@routeflow/pricing";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { NumberingService } from "../import/numbering.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { StorageService } from "../storage/storage.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { FINGERPRINT_INCLUDE, invoiceFingerprint } from "./invoice-send-state";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const API_DIR = path.resolve(__dirname, "../..");
const REPO_ROOT = path.resolve(API_DIR, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/repair-b1659-links.mjs");
const RUN = randomUUID().slice(0, 8);
const WORK = path.join(REPO_ROOT, "local-assets", "b1659-repair-db-spec", RUN);

describeDb("B1659 repair-b1659-links.mjs on real Postgres (R1-R7)", () => {
  let prisma: PrismaClient;
  let pool: Pool;
  let seq = 0;
  let guardSha = "";
  let appPrisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    const url = requireLocalDatabaseUrl();
    for (const f of ["invoice-line-relink", "invoiced-qty-derive", "order-billing-lock"]) {
      const p = path.join(API_DIR, "dist", "invoices", `${f}.js`);
      if (!fs.existsSync(p))
        throw new Error(`run \`npm run build -w apps/api\` first: ${p} is missing`);
    }
    pool = new Pool({ connectionString: url });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    await prisma.$connect();
    guardSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
    fs.mkdirSync(WORK, { recursive: true });

    // the real InvoicesService (RU-2 bills the gap through the split, createPartialFromOrder), on the same database
    tenantCtx = new TenantContextService();
    appPrisma = new PrismaService(tenantCtx);
    await appPrisma.$connect();
    const stub = (provide: InjectionToken, useValue: unknown = {}): Provider => ({
      provide,
      useValue,
    });
    const module = await Test.createTestingModule({
      providers: [
        InvoicesService,
        EstimatesService,
        NumberingService,
        stub(PrismaService, appPrisma),
        stub(SellingRestrictionsService, { assertLinesSellable: jest.fn() }),
        stub(SystemConfigService, {
          get: jest.fn().mockResolvedValue(null),
          getAll: jest.fn().mockResolvedValue({}),
        }),
        stub(EntitlementsService, { hasFlag: jest.fn().mockResolvedValue(false) }),
        stub(RegulatedLedgerService, {
          writeSaleEntries: jest.fn(),
          reverseInvoiceEntries: jest.fn(),
          settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
        }),
        stub(AuthorizationGuardService, {
          assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
          checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
        }),
        stub(CreditNotesService, {
          autoApplyOldestCreditsInTx: jest
            .fn()
            .mockResolvedValue({ applied: 0, invoiceStatus: null }),
          settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
          releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
        }),
        entitlementAuthorityFromEntitlements,
        ...[
          RouteFlowGateway,
          EmailService,
          InvoicePdfService,
          StorageService,
          MessagingService,
          CommissionEngineService,
        ].map((provide) => stub(provide)),
      ],
    }).compile();
    invoices = module.get(InvoicesService);
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      await (async () => {
        await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
        await (prisma as any).numberingSequence.deleteMany({ where: { tenantId } });
        await prisma.invoiceItem.deleteMany({ where: { tenantId } });
        await prisma.invoice.deleteMany({ where: { tenantId } });
        await prisma.orderItem.deleteMany({ where: { order: { tenantId } } });
        await prisma.order.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.customer.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.deleteMany({ where: { id: tenantId } });
      })().catch(() => undefined);
    }
    fs.rmSync(WORK, { recursive: true, force: true });
    await appPrisma?.$disconnect();
    await prisma?.$disconnect();
    await pool?.end();
  });

  // ---- seeding -------------------------------------------------------------------------------------------------

  type Seed = Awaited<ReturnType<typeof seedTenant>>;

  async function seedTenant() {
    seq += 1;
    const slug = assertTestTenant(`qa-b1659rl-${RUN}-${seq}`, "repair-b1659-links.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1659 repair ${slug}` } });
    tenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "CUSTOMER",
        tenantId: tenant.id,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: "B1659",
        contactName: "B1659",
        tenantId: tenant.id,
      } as any,
    });
    const products: Array<{ id: string }> = [];
    for (const n of ["P1", "P2"]) {
      products.push(
        await prisma.product.create({
          data: { name: `${n} ${slug}`, unit: "ea", pricePerUnit: 10, tenantId: tenant.id } as any,
        }),
      );
    }
    return { tenantId: tenant.id, customerId: customer.id, p1: products[0].id, p2: products[1].id };
  }

  interface LineSpec {
    productId?: string;
    name?: string;
    qty: number;
    subtotal: number;
    invoicedQty?: number;
  }

  async function seedOrder(s: Seed, status: string, lines: LineSpec[]) {
    const order = await prisma.order.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderNumber: `ORD-RL-${randomUUID().slice(0, 8)}`,
        status,
        subtotal: lines.reduce((a, l) => a + l.subtotal, 0),
        total: lines.reduce((a, l) => a + l.subtotal, 0),
      } as any,
    });
    const ids: string[] = [];
    for (const l of lines) {
      const it = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          productId: l.productId ?? null,
          name: l.productId ? null : (l.name ?? "Custom"),
          qty: l.qty,
          unitPrice: l.subtotal / l.qty,
          subtotal: l.subtotal,
          status: "CONFIRMED",
          deliveredQty: status === "DELIVERED" ? l.qty : 0,
          invoicedQty: l.invoicedQty ?? 0,
          tenantId: s.tenantId,
        } as any,
      });
      ids.push(it.id);
    }
    return { orderId: order.id, lineIds: ids };
  }

  interface ItemSpec {
    productId?: string;
    description: string;
    qty: number;
    subtotal: number;
    orderItemId?: string;
  }

  /** `paidAmount` defaults to the total for a PAID invoice (payments match), to nothing otherwise. */
  async function seedInvoice(
    s: Seed,
    orderId: string | null,
    status: string,
    items: ItemSpec[],
    paidAmount?: number,
  ) {
    const subtotal = items.reduce((a, i) => a + i.subtotal, 0);
    const paying = paidAmount ?? (status === "PAID" ? subtotal : 0);
    const inv = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderId,
        invoiceNumber: `INV-RL-${randomUUID().slice(0, 8)}`,
        status,
        subtotal,
        total: subtotal,
        pdfUrl: status === "PAID" ? "https://example.invalid/invoice.pdf" : null,
        items: {
          create: items.map((i) => ({
            tenantId: s.tenantId,
            orderItemId: i.orderItemId ?? null,
            productId: i.productId ?? null,
            description: i.description,
            qty: i.qty,
            unitPrice: i.subtotal / i.qty,
            subtotal: i.subtotal,
          })),
        },
      } as any,
      include: { items: { orderBy: { createdAt: "asc" } } },
    });
    if (paying > 0)
      await prisma.invoicePayment.create({
        data: { tenantId: s.tenantId, invoiceId: inv.id, amount: paying, method: "CASH" } as any,
      });
    return { invoiceId: inv.id, itemIds: inv.items.map((i: any) => i.id) as string[] };
  }

  // ---- running the script --------------------------------------------------------------------------------------

  const run = (args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: API_DIR,
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, PROTECTED_TENANT_SLUGS: "" },
    });

  interface Plan {
    path: string;
    sha: string;
    stdout: string;
    body: {
      counts: Record<string, number>;
      orders: Array<{
        orderId: string;
        class: string;
        links: unknown[];
        reasons: string[];
        unbilled: Array<{ orderItemId: string; qty: number }>;
      }>;
    };
  }

  function dryRun(s: Seed, name: string, extra: string[] = []): Plan {
    const out = path.join(WORK, `${name}.json`);
    const r = run([`--tenant=${s.tenantId}`, "--out", out, ...extra]);
    expect(r.stderr).not.toMatch(/Error|refus/i);
    expect(r.status).toBe(0);
    const sha = /plan sha256: ([0-9a-f]{64})/.exec(r.stdout)?.[1];
    expect(sha).toBeDefined();
    return {
      path: out,
      sha: sha as string,
      stdout: r.stdout,
      body: JSON.parse(fs.readFileSync(out, "utf8")),
    };
  }

  const applyArgs = (s: Seed, p: Plan) => [
    `--tenant=${s.tenantId}`,
    "--apply",
    "--plan",
    p.path,
    "--confirm-plan",
    p.sha,
    "--guard-sha",
    guardSha,
    "--i-have-a-fresh-backup",
  ];

  const outcomes = (p: Plan): Record<string, string> => {
    const file = `${p.path}.result.json`;
    const rows: Array<{ orderId: string; outcome: string }> = JSON.parse(
      fs.readFileSync(file, "utf8"),
    ).orders;
    return Object.fromEntries(rows.map((r) => [r.orderId, r.outcome]));
  };

  // ---- reads ---------------------------------------------------------------------------------------------------

  const linkOf = async (itemId: string) =>
    (await prisma.invoiceItem.findUnique({ where: { id: itemId } }))!.orderItemId;
  const counterOf = async (lineId: string) =>
    Number((await prisma.orderItem.findUnique({ where: { id: lineId } }))!.invoicedQty);

  /** The one predicate, over what is in the database now: the same inputs the finder builds. */
  async function mismatch(s: Seed, orderId: string) {
    const order = (await prisma.order.findUnique({
      where: { id: orderId },
      include: { lineItems: true },
    }))!;
    const invoices = await prisma.invoice.findMany({
      where: { orderId, status: { not: "VOID" }, tenantId: s.tenantId },
      include: { items: true },
    });
    const lineIds = order.lineItems.map((l) => l.id);
    const billed = await prisma.invoiceItem.findMany({
      where: { orderItemId: { in: lineIds }, invoice: { status: { not: "VOID" } } },
      select: { orderItemId: true, qty: true, subtotal: true },
    });
    return orderInvoiceMismatch(
      {
        id: order.id,
        status: order.status,
        lines: order.lineItems
          .filter((l) => l.status !== "CANCELLED")
          .map((l) => ({
            ...l,
            qty: Number(l.qty),
            deliveredQty: Number(l.deliveredQty),
            invoicedQty: Number(l.invoicedQty),
            subtotal: Number(l.subtotal),
          })) as any,
      },
      invoices.map((i) => ({
        id: i.id,
        status: i.status,
        items: i.items.map((it) => ({
          ...it,
          qty: Number(it.qty),
          subtotal: Number(it.subtotal),
        })) as any,
      })),
      billed.map((b) => ({
        orderItemId: b.orderItemId,
        qty: Number(b.qty),
        subtotal: Number(b.subtotal),
      })),
    );
  }

  const invoiceState = async (invoiceId: string) => {
    const row = await prisma.invoice.findUnique({ where: { id: invoiceId } });
    const full = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: FINGERPRINT_INCLUDE as any,
    });
    return { row, fingerprint: invoiceFingerprint(full as any) };
  };

  // ---- rows ----------------------------------------------------------------------------------------------------

  it("R2 + R5: an exact pair on a PAID invoice is linked and its counter raised; the PAID invoice is untouched; a PARTIAL order beside it is not", async () => {
    const s = await seedTenant();
    const a = await seedOrder(s, "DELIVERED", [
      { productId: s.p1, qty: 10, subtotal: 100, invoicedQty: 10 },
    ]);
    const paid = await seedInvoice(s, a.orderId, "PAID", [
      { productId: s.p1, description: "P1", qty: 10, subtotal: 100 },
    ]);
    const b = await seedOrder(s, "DELIVERED", [
      { productId: s.p1, qty: 10, subtotal: 100, invoicedQty: 10 },
      { productId: s.p2, qty: 10, subtotal: 100, invoicedQty: 6 },
    ]);
    const partial = await seedInvoice(s, b.orderId, "PAID", [
      { productId: s.p1, description: "P1", qty: 10, subtotal: 100 },
      { productId: s.p2, description: "P2", qty: 6, subtotal: 60 },
    ]);
    expect((await mismatch(s, a.orderId))?.high).toBe(true);
    const before = await invoiceState(paid.invoiceId);

    const plan = dryRun(s, "r2");
    const byOrder = Object.fromEntries(plan.body.orders.map((o) => [o.orderId, o.class]));
    expect(byOrder).toEqual({ [a.orderId]: "REPAIR", [b.orderId]: "PARTIAL" });
    // the dry run is read-only
    expect(await linkOf(paid.itemIds[0])).toBeNull();
    expect(await counterOf(a.lineIds[0])).toBe(10);

    const r = run(applyArgs(s, plan));
    expect(r.status).toBe(0);
    expect(outcomes(plan)).toEqual({ [a.orderId]: "REPAIRED" });
    expect(await linkOf(paid.itemIds[0])).toBe(a.lineIds[0]);
    expect(await counterOf(a.lineIds[0])).toBe(10);
    expect(await mismatch(s, a.orderId)).toBeNull();
    // R5: the invoice a customer holds is the same row and the same send-state fingerprint
    expect(await invoiceState(paid.invoiceId)).toEqual(before);
    // R3: the PARTIAL order was never written
    expect(await linkOf(partial.itemIds[0])).toBeNull();
    expect(await linkOf(partial.itemIds[1])).toBeNull();
    expect([await counterOf(b.lineIds[0]), await counterOf(b.lineIds[1])]).toEqual([10, 6]);
  });

  it("R2 (counter): an exact pair on a DRAFT whose counter is 0 is linked and the counter raised to what the invoice bills", async () => {
    const s = await seedTenant();
    const o = await seedOrder(s, "CONFIRMED", [{ productId: s.p1, qty: 10, subtotal: 100 }]);
    const inv = await seedInvoice(s, o.orderId, "DRAFT", [
      { productId: s.p1, description: "P1", qty: 10, subtotal: 100 },
    ]);
    const plan = dryRun(s, "r2-counter");
    expect(plan.body.orders.map((x) => [x.orderId, x.class])).toEqual([[o.orderId, "REPAIR"]]);
    // the dry run prints each link and counter it would write (ids and counts), then that the totals are unchanged
    expect(plan.stdout).toContain(`order ${o.orderId} REPAIR: 1 link, 1 counter`);
    expect(plan.stdout).toContain(
      `  link: invoice line ${inv.itemIds[0]} -> order line ${o.lineIds[0]}`,
    );
    expect(plan.stdout).toContain(`  counter: order line ${o.lineIds[0]} invoiced qty 0 -> 10`);
    expect(plan.stdout).toContain("totals unchanged: 1 link and 1 counter on 1 order;");
    expect(run(applyArgs(s, plan)).status).toBe(0);
    expect(outcomes(plan)).toEqual({ [o.orderId]: "REPAIRED" });
    expect(await linkOf(inv.itemIds[0])).toBe(o.lineIds[0]);
    expect(await counterOf(o.lineIds[0])).toBe(10);
    expect(await mismatch(s, o.orderId)).toBeNull();
  });

  it("R1: a renamed custom line billed 10 with its counter at 10 is NONE: nothing is written and the counter stays 10", async () => {
    const s = await seedTenant();
    const o = await seedOrder(s, "DELIVERED", [
      { name: "New tray", qty: 10, subtotal: 100, invoicedQty: 10 },
    ]);
    const inv = await seedInvoice(s, o.orderId, "DRAFT", [
      { description: "Old tray", qty: 10, subtotal: 100 },
    ]);
    const plan = dryRun(s, "r1");
    expect(plan.body.orders.map((x) => [x.orderId, x.class])).toEqual([[o.orderId, "NONE"]]);
    // a plan with no REPAIR order has nothing to apply: refused, and nothing moved
    const r = run(applyArgs(s, plan));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("nothing to apply");
    expect(await linkOf(inv.itemIds[0])).toBeNull();
    expect(await counterOf(o.lineIds[0])).toBe(10);
  });

  it("R4: an invoice line edited between the plan and the apply: the re-verify skips the order and nothing is written", async () => {
    const s = await seedTenant();
    const o = await seedOrder(s, "DELIVERED", [
      { productId: s.p1, qty: 10, subtotal: 100, invoicedQty: 10 },
    ]);
    const inv = await seedInvoice(s, o.orderId, "DRAFT", [
      { productId: s.p1, description: "P1", qty: 10, subtotal: 100 },
    ]);
    const plan = dryRun(s, "r4");
    expect(plan.body.orders[0].class).toBe("REPAIR");
    await prisma.invoiceItem.update({
      where: { id: inv.itemIds[0] },
      data: { description: "P1 edited" },
    });
    const r = run(applyArgs(s, plan));
    expect(r.status).toBe(0);
    expect(outcomes(plan)).toEqual({ [o.orderId]: "SKIPPED_CHANGED" });
    expect(await linkOf(inv.itemIds[0])).toBeNull();
    expect(await counterOf(o.lineIds[0])).toBe(10);
  });

  it("R6: a write that would lower a counter (a line billed on a batch invoice) is rolled back whole and listed", async () => {
    const s = await seedTenant();
    const o = await seedOrder(s, "DELIVERED", [
      { productId: s.p1, qty: 5, subtotal: 50, invoicedQty: 5 },
      { productId: s.p2, qty: 3, subtotal: 30 },
    ]);
    // 5 of line 1 are billed on a batch invoice that belongs to no order: the predicate counts it, the derive cannot
    await seedInvoice(s, null, "DRAFT", [
      { productId: s.p1, description: "P1", qty: 5, subtotal: 50, orderItemId: o.lineIds[0] },
    ]);
    const own = await seedInvoice(s, o.orderId, "DRAFT", [
      { productId: s.p2, description: "P2", qty: 3, subtotal: 30 },
    ]);
    const plan = dryRun(s, "r6");
    expect(plan.body.orders.map((x) => [x.orderId, x.class])).toEqual([[o.orderId, "REPAIR"]]);
    const r = run(applyArgs(s, plan));
    expect(r.status).toBe(0);
    expect(outcomes(plan)).toEqual({ [o.orderId]: "ROLLED_BACK_COUNTER_DOWN" });
    // the exact pair on the order's own invoice was linked inside the transaction and went back with it
    expect(await linkOf(own.itemIds[0])).toBeNull();
    expect([await counterOf(o.lineIds[0]), await counterOf(o.lineIds[1])]).toEqual([5, 0]);
  });

  it("R8: an exact pair on a PAID invoice whose payments do not match its total is held: printed, never planned, nothing written", async () => {
    const s = await seedTenant();
    const o = await seedOrder(s, "DELIVERED", [
      { productId: s.p1, qty: 10, subtotal: 100, invoicedQty: 10 },
    ]);
    const inv = await seedInvoice(
      s,
      o.orderId,
      "PAID",
      [{ productId: s.p1, description: "P1", qty: 10, subtotal: 100 }],
      60,
    );
    const plan = dryRun(s, "r8");
    expect(plan.body.orders).toHaveLength(1);
    expect(plan.body.orders[0]).toMatchObject({
      orderId: o.orderId,
      class: "PARTIAL",
      links: [],
      counters: [],
      reasons: ["PAYMENT_MISMATCH"],
    });
    expect(plan.stdout).toContain(`order ${o.orderId} PARTIAL: held, PAYMENT_MISMATCH`);
    expect(plan.body.counts.REPAIR).toBe(0);
    // nothing to apply, and the row is untouched
    expect(run(applyArgs(s, plan)).status).not.toBe(0);
    expect(await linkOf(inv.itemIds[0])).toBeNull();
    expect(await counterOf(o.lineIds[0])).toBe(10);
  });

  // ---- R-1710 part 2: --accept-unbilled ------------------------------------------------------------------------

  /** DELIVERED order: L1 (P1 x10) is billed 10 on an ISSUED invoice, its link lost; L2 (P2 x4) is on no invoice: the gap. */
  async function seedGapOrder(s: Seed) {
    const o = await seedOrder(s, "DELIVERED", [
      { productId: s.p1, qty: 10, subtotal: 100, invoicedQty: 10 },
      { productId: s.p2, qty: 4, subtotal: 40, invoicedQty: 0 },
    ]);
    const inv = await seedInvoice(s, o.orderId, "SENT", [
      { productId: s.p1, description: "P1", qty: 10, subtotal: 100 },
    ]);
    return { ...o, ...inv };
  }

  const issuedShape = async (invoiceId: string) => {
    const row = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { items: { orderBy: { id: "asc" } } },
    });
    return {
      total: String(row!.total),
      status: row!.status,
      updatedAt: row!.updatedAt.toISOString(),
      items: row!.items.map((i) => [i.id, i.description, String(i.qty), String(i.subtotal)]),
    };
  };

  const splitGap = (s: Seed, orderId: string, lineId: string, qty: number) =>
    tenantCtx.run(s.tenantId, () =>
      invoices.createPartialFromOrder(orderId, { items: [{ orderItemId: lineId, qty }] } as any),
    );

  it("RU-1: without --accept-unbilled the gap order is PARTIAL and nothing is planned; --orders alone does not widen it; the split is refused", async () => {
    const s = await seedTenant();
    const o = await seedGapOrder(s);
    for (const extra of [[], ["--orders", o.orderId]]) {
      const plan = dryRun(s, `ru1-${extra.length}`, extra);
      expect(plan.body.orders).toHaveLength(1);
      expect(plan.body.orders[0]).toMatchObject({
        orderId: o.orderId,
        class: "PARTIAL",
        links: [],
        unbilled: [],
      });
    }
    // today's dead end: the split names the unlinked exact line and refuses
    await expect(splitGap(s, o.orderId, o.lineIds[1], 4)).rejects.toMatchObject({
      response: { code: "ORDER_INVOICES_NEED_REVIEW" },
    });
  });

  it("RU-2: listed, the order is REPAIR_UNBILLED; apply links and keeps the counters; the split then bills exactly the gap; the issued invoice is unchanged", async () => {
    const s = await seedTenant();
    const o = await seedGapOrder(s);
    const issuedBefore = await issuedShape(o.invoiceId);
    const stateBefore = await invoiceState(o.invoiceId);

    const plan = dryRun(s, "ru2", ["--orders", o.orderId, "--accept-unbilled", o.orderId]);
    expect(plan.body.orders[0]).toMatchObject({
      orderId: o.orderId,
      class: "REPAIR_UNBILLED",
      unbilled: [{ orderItemId: o.lineIds[1], qty: 4 }],
    });
    expect(plan.stdout).toContain(
      `order ${o.orderId} REPAIR_UNBILLED: 1 link, 0 counters, 1 unbilled line`,
    );
    expect(plan.stdout).toContain(`unbilled: order line ${o.lineIds[1]} qty 4`);
    // the plan and the printout carry ids, codes and quantities only
    expect(JSON.stringify(plan.body)).not.toMatch(/B1659|P1 |P2 |@example/);
    // read-only dry run
    expect(await linkOf(o.itemIds[0])).toBeNull();

    const r = run([...applyArgs(s, plan)]);
    expect(r.status).toBe(0);
    expect(outcomes(plan)).toEqual({ [o.orderId]: "REPAIRED" });
    expect(await linkOf(o.itemIds[0])).toBe(o.lineIds[0]);
    expect(await counterOf(o.lineIds[0])).toBe(10);
    expect(await counterOf(o.lineIds[1])).toBe(0);
    // after: exactly the gap, nothing else
    const after = await mismatch(s, o.orderId);
    expect(after?.findings.map((f) => `${f.code}:${f.orderItemId}`)).toEqual([
      `DELIVERED_UNBILLED:${o.lineIds[1]}`,
    ]);
    // the repair billed nothing: still one invoice, the issued one, byte-for-byte
    expect(await prisma.invoice.count({ where: { orderId: o.orderId } })).toBe(1);
    expect(await issuedShape(o.invoiceId)).toEqual(issuedBefore);
    expect(await invoiceState(o.invoiceId)).toEqual(stateBefore);

    // the split (POST from-order/:id/partial) now succeeds and its draft bills exactly the gap
    const draft: any = await splitGap(s, o.orderId, o.lineIds[1], 4);
    expect(draft.status).toBe("DRAFT");
    const items = await prisma.invoiceItem.findMany({ where: { invoiceId: draft.id } });
    expect(items).toHaveLength(1);
    expect(items[0].orderItemId).toBe(o.lineIds[1]);
    expect(Number(items[0].qty)).toBe(4);
    expect(await counterOf(o.lineIds[1])).toBe(4);
    expect(await mismatch(s, o.orderId)).toBeNull();
    // and the issued invoice is still untouched
    expect(await issuedShape(o.invoiceId)).toEqual(issuedBefore);
  });

  it("RU-6: after the repair the printout lists the line still to bill, and a replayed apply never overwrites the first result file", async () => {
    const s = await seedTenant();
    const o = await seedGapOrder(s);
    const plan = dryRun(s, "ru6", ["--orders", o.orderId, "--accept-unbilled", o.orderId]);

    const first = run(applyArgs(s, plan));
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(`order ${o.orderId} repaired; 1 unbilled line still to bill`);
    expect(first.stdout).toContain(`still to bill: order line ${o.lineIds[1]} qty 4`);
    const resultFile = `${plan.path}.result.json`;
    const firstBody = fs.readFileSync(resultFile, "utf8");
    expect(outcomes(plan)).toEqual({ [o.orderId]: "REPAIRED" });

    // a fresh dry run: the order is NONE, not written, and still says what is left to bill (never "0 lines left")
    const again = dryRun(s, "ru6-after");
    expect(again.stdout).toContain(
      `order ${o.orderId} NONE: not written, 1 unbilled line still to bill`,
    );
    expect(again.stdout).toContain(`unbilled: order line ${o.lineIds[1]} qty 4`);
    expect(again.stdout).not.toMatch(/\b0 lines left/);

    // replaying the same plan: the first record is byte-for-byte what it was; the replay has its own file
    const replay = run(applyArgs(s, plan));
    expect(replay.status).toBe(0);
    expect(fs.readFileSync(resultFile, "utf8")).toBe(firstBody);
    const stamped = fs
      .readdirSync(WORK)
      .filter((f) => f.startsWith("ru6.json.result-") && f.endsWith(".json"));
    expect(stamped).toHaveLength(1);
  });

  it("RU-3: listed, but an invoice line is QTY_DIFF: the order stays PARTIAL and is not written", async () => {
    const s = await seedTenant();
    const o = await seedOrder(s, "DELIVERED", [
      { productId: s.p1, qty: 10, subtotal: 100, invoicedQty: 10 },
      { productId: s.p2, qty: 10, subtotal: 100, invoicedQty: 6 },
    ]);
    const inv = await seedInvoice(s, o.orderId, "SENT", [
      { productId: s.p1, description: "P1", qty: 10, subtotal: 100 },
      { productId: s.p2, description: "P2", qty: 6, subtotal: 60 },
    ]);
    const plan = dryRun(s, "ru3", ["--orders", o.orderId, "--accept-unbilled", o.orderId]);
    expect(plan.body.orders[0]).toMatchObject({ class: "PARTIAL", links: [], unbilled: [] });
    expect(run(applyArgs(s, plan)).status).not.toBe(0); // nothing to apply
    expect(await linkOf(inv.itemIds[0])).toBeNull();
    expect(await linkOf(inv.itemIds[1])).toBeNull();
    expect([await counterOf(o.lineIds[0]), await counterOf(o.lineIds[1])]).toEqual([10, 6]);
  });

  it("RU-4: --accept-unbilled naming an unflagged order, another tenant's order, an unknown id, or an id outside --orders: exit 1, no plan, nothing written", async () => {
    const s = await seedTenant();
    const flagged = await seedGapOrder(s);
    const clean = await seedOrder(s, "DELIVERED", [
      { productId: s.p1, qty: 10, subtotal: 100, invoicedQty: 10 },
    ]);
    await seedInvoice(s, clean.orderId, "SENT", [
      { productId: s.p1, description: "P1", qty: 10, subtotal: 100, orderItemId: clean.lineIds[0] },
    ]);
    const other = await seedTenant();
    const foreign = await seedGapOrder(other);

    const cases: Array<[string, string[]]> = [
      ["unflagged", ["--accept-unbilled", `${flagged.orderId},${clean.orderId}`]],
      ["foreign", ["--accept-unbilled", `${flagged.orderId},${foreign.orderId}`]],
      ["unknown", ["--accept-unbilled", randomUUID()]],
      ["outside-orders", ["--orders", clean.orderId, "--accept-unbilled", flagged.orderId]],
    ];
    for (const [name, extra] of cases) {
      const out = path.join(WORK, `ru4-${name}.json`);
      const r = run([`--tenant=${s.tenantId}`, "--out", out, ...extra]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/refusing/);
      expect(fs.existsSync(out)).toBe(false);
    }
    // nothing moved on either tenant, and a listed id never leaked into another tenant's order
    expect(await linkOf(flagged.itemIds[0])).toBeNull();
    expect(await linkOf(foreign.itemIds[0])).toBeNull();
    expect(await counterOf(flagged.lineIds[1])).toBe(0);
  });

  it("R7: --apply without --confirm-plan, --guard-sha or the backup flag, or with a wrong sha, writes nothing and exits non-zero", async () => {
    const s = await seedTenant();
    const o = await seedOrder(s, "DELIVERED", [
      { productId: s.p1, qty: 10, subtotal: 100, invoicedQty: 10 },
    ]);
    const inv = await seedInvoice(s, o.orderId, "PAID", [
      { productId: s.p1, description: "P1", qty: 10, subtotal: 100 },
    ]);
    const plan = dryRun(s, "r7");
    const full = applyArgs(s, plan);
    const without = (flag: string, hasValue: boolean) => {
      const i = full.indexOf(flag);
      return full.filter((_, k) => k !== i && !(hasValue && k === i + 1));
    };
    const attempts: string[][] = [
      without("--confirm-plan", true),
      without("--guard-sha", true),
      without("--i-have-a-fresh-backup", false),
      full.map((a) => (a === plan.sha ? "0".repeat(64) : a)),
      full.map((a) => (a === guardSha ? "0".repeat(40) : a)),
    ];
    for (const args of attempts) {
      const r = run(args);
      expect(r.status).not.toBe(0);
      expect(await linkOf(inv.itemIds[0])).toBeNull();
      expect(await counterOf(o.lineIds[0])).toBe(10);
    }
    // control: the complete set passes
    expect(run(full).status).toBe(0);
    expect(await linkOf(inv.itemIds[0])).toBe(o.lineIds[0]);
  });
});
