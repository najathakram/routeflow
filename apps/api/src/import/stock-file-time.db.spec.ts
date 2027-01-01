/**
 * W-3418 (G4 "The stock file"), real Postgres, through the requests the import page sends: multipart `file` and `page`, first
 * `?dryRun=true` when the file is chosen, then the import. Each case also runs a plain import (no `page`, as an old page and
 * the API send it) on a twin product and pins today's figure for it.
 */
import { randomUUID } from "crypto";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { InventoryImportResult } from "@routeflow/types";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { CustomersService } from "../customers/customers.service";
import { applyStockMovements } from "../inventory/stock-movements";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { ProductsExportService, PRODUCTS_EXPORT_BATCH } from "../products/products-export.service";
import { SalesFactsService } from "../sales-facts/sales-facts.service";
import { ProductsService } from "../products/products.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { ExternalRefService } from "./external-ref.service";
import { ImportController } from "./import.controller";
import { ImportService } from "./import.service";
import { NumberingService } from "./numbering.service";
import { ProductImportJobService } from "./product-import-job.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const ZONE = "America/New_York";

/** What the page puts in `page`: when the file is chosen, and when Import is pressed. */
const chosen = (saved: Date) => JSON.stringify({ clock: Date.now(), saved: saved.getTime() });
type Press = { time?: boolean; own?: number[] };
/** The page's choices (`useStockFileCheck`): export rows stay unless pressed, the time counts only when pressed. */
function imported({ rows, saved }: InventoryImportResult, { time = false, own = [] }: Press) {
  const leave = rows
    .filter((r) => r.file?.own && (r.file.own === "goods") !== own.includes(r.row))
    .concat(rows.filter((r) => time && r.file?.own === "counted"))
    .map((r) => r.row);
  const timed = rows.filter(
    (r) => time && r.file && r.file.own !== "goods" && !leave.includes(r.row),
  );
  if (leave.length + timed.length === 0) return undefined;
  return JSON.stringify({ saved: saved?.at, leave, time: timed.map((r) => r.row) });
}

/** "Counted at 9:00 AM: 880, now 865. The file is from 8:14 AM." */
const counted = (figures: string) =>
  expect.stringMatching(
    new RegExp(`^Counted at [^:]+:\\d\\d .M: ${figures}\\. The file is from .+M\\.$`),
  );

describeDb("W-3418 the stock file and the time it was saved (real Postgres)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let tenantId: string;
  let userId: string;
  let customerId: string;
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const slug = assertTestTenant(`qa-w3418-${RUN}`, "stock-file-time.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: "Acme" } })).id;
    await prisma.tenantConfig.create({ data: { tenantId, timezone: ZONE } });
    const user = (role: "TENANT_ADMIN" | "CUSTOMER") =>
      prisma.user.create({
        data: {
          email: `${role}-${RUN}@example.invalid`.toLowerCase(),
          username: `${role}_${RUN}`.toLowerCase(),
          role,
          tenantId,
        } as any,
      });
    userId = (await user("TENANT_ADMIN")).id;
    const buyer = await user("CUSTOMER");
    customerId = (
      await prisma.customer.create({
        data: { tenantId, userId: buyer.id, businessName: "Acme Shop", contactName: "A" },
      })
    ).id;
    const module = await Test.createTestingModule({
      controllers: [ImportController],
      providers: [
        ImportService,
        NumberingService,
        ExternalRefService,
        ProductsExportService,
        SalesFactsService,
        AuditService,
        { provide: PRODUCTS_EXPORT_BATCH, useValue: 2 },
        { provide: PrismaService, useValue: prisma },
        { provide: VendorBillsService, useValue: {} },
        { provide: ProductImportJobService, useValue: {} },
        { provide: CustomersService, useValue: {} },
        { provide: ProductsService, useValue: {} },
        { provide: SellingRestrictionsService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (c: any) => {
          c.switchToHttp().getRequest().user = { sub: userId, tenantId, role: "TENANT_ADMIN" };
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.use(
      (_req: unknown, _res: unknown, next: () => void) => void ctx.run(tenantId, next as any),
    );
    await listenOnLoopback(app);
  });

  afterAll(async () => {
    await app?.close();
    const where = { where: { tenantId } };
    await prisma.invoice.deleteMany(where).catch(() => {});
    await prisma.stockMovement.deleteMany(where).catch(() => {});
    await prisma.order.deleteMany(where).catch(() => {});
    await prisma.auditLog.deleteMany(where).catch(() => {});
    await prisma.product.deleteMany(where).catch(() => {});
    await prisma.customer.deleteMany(where).catch(() => {});
    await prisma.user.deleteMany(where).catch(() => {});
    await prisma.tenantConfig.deleteMany(where).catch(() => {});
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {});
    await prisma.$disconnect();
  });

  type Row = Parameters<typeof applyStockMovements>[2] extends infer R
    ? Extract<R, unknown[]>[number]
    : never;
  const move = (row: Row) =>
    prisma.$transaction((tx) => applyStockMovements(tx as never, tenantId, [row]));

  /** A product whose stock came in three days ago, like every other row through the one stock writer. */
  async function product(stock: number) {
    const sku = `W3418-${RUN}-${++seq}`;
    const { id } = await prisma.product.create({
      data: {
        tenantId,
        name: `Cherry ${seq}`,
        sku,
        unit: "unit",
        pricePerUnit: 5,
        averageCost: 2.5,
        currentStock: 0,
      },
    });
    const at = new Date(Date.now() - 3 * DAY);
    await move({
      productId: id,
      type: "PURCHASE",
      quantity: stock,
      createdAt: at,
      effectiveAt: at,
    });
    return { id, sku };
  }
  type P = Awaited<ReturnType<typeof product>>;

  /** A sale the way an order books it; `orderDate` is stored as the house stamp of the day. */
  async function sell(p: P, qty: number, invoiceNumber: string, day?: string) {
    const orderDate = day ? new Date(`${day}T00:00:00.000Z`) : undefined;
    const order = await prisma.order.create({ data: { tenantId, customerId, orderDate } });
    await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId: order.id,
        invoiceNumber: `${invoiceNumber}-${seq}`,
        subtotal: 0,
        total: 0,
      },
    });
    await move({
      productId: p.id,
      type: "SALE",
      quantity: -qty,
      reference: `ORDER:${order.id}`,
      notes: "CREATE",
    });
    return `${invoiceNumber}-${seq}`;
  }
  const count = (p: P, target: number) =>
    move({
      productId: p.id,
      type: "ADJUSTMENT",
      target,
      reference: "PRODUCT_COUNT",
      notes: `mode=REPLACE counted=${target}`,
      reason: "DAMAGED", // a person picks the reason: it must not decide
    });

  const plainFile = (p: P, figure: number) => `SKU,Closing Stock\n${p.sku},${figure}\n`;
  async function send(csv: string, page?: string, query = ""): Promise<InventoryImportResult> {
    const req = request(app.getHttpServer())
      .post(`/import/inventory${query}`)
      .attach("file", Buffer.from(csv), "stock.csv");
    if (page !== undefined) req.field("page", page);
    const res = await req;
    expect({ status: res.status, message: res.body.message }).toEqual({ status: 200 });
    return res.body;
  }
  const check = (csv: string, saved: Date) => send(csv, chosen(saved), "?dryRun=true");
  const stockOf = async (p: P) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).currentStock);
  /** The figure on the product and on its last stock row; a stock file never moves the average cost. */
  async function shelf(p: P) {
    const last = await prisma.stockMovement.findFirstOrThrow({
      where: { tenantId, productId: p.id },
      orderBy: { createdAt: "desc" },
    });
    const now = await prisma.product.findUniqueOrThrow({ where: { id: p.id } });
    expect([now.averageCost, last.avgCostAfter].map(Number)).toEqual([2.5, 2.5]);
    expect(Number(last.stockAfter)).toBe(Number(now.currentStock));
    return Number(now.currentStock);
  }
  /** The second, plain import of every comparison: today's result, the file's figure. */
  async function plainGives(csv: string, p: P, figure: number) {
    const res = await send(csv);
    expect(res.rows[0]).not.toHaveProperty("file");
    expect(res.updated).toBe(res.rows.length); // as always, also when the figure already stood there
    expect(await stockOf(p)).toBe(figure);
  }
  /** The page end to end: choose the file, press, Import. */
  async function load(csv: string, saved: Date, press: Press = {}) {
    const seen = await check(csv, saved);
    return send(csv, imported(seen, press));
  }
  /** RouteFlow's own export of these products, downloaded now. */
  async function exportOf(...ps: P[]) {
    const { csv } = await ctx.run(tenantId, () =>
      app.get(ProductsExportService).prepare({}, { userId }),
    );
    let out = "";
    await ctx.run(tenantId, async () => {
      for await (const chunk of csv) out += chunk;
    });
    const [head, ...lines] = out.split("\r\n");
    return [head, ...lines.filter((l) => ps.some((p) => l.includes(p.id)))].join("\r\n");
  }
  const handFix = (p: P, quantity: number) =>
    move({ productId: p.id, type: "ADJUSTMENT", quantity, notes: "fixed by hand" });
  const ago = (ms: number) => new Date(Date.now() - ms);
  const clockOf = (d: Date) =>
    d
      .toLocaleString("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit" })
      .replace(/\u202f/g, " ");
  const dayIn = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: ZONE });

  describe("before Import", () => {
    it("both figures and the sales behind them; the check writes nothing", async () => {
      const p = await product(1000);
      // The middle of a minute: the server adds the request's own time to it, and the sentence below quotes the minute.
      const saved = new Date(ago(10 * MIN).setSeconds(30, 0));
      const a = await sell(p, 10, "1040");
      const b = await sell(p, 5, "1041");
      const { rows } = await check(plainFile(p, 1000), saved);
      expect(rows[0]).toMatchObject({ fromPieces: 985, toPieces: 1000, status: "set" });
      expect(rows[0].file?.figure).toBe(985);
      const [says] = rows[0].file?.says ?? [];
      expect(says).toMatch(/^With the time: 985, 15 sold since /);
      expect(says).toContain(`${clockOf(saved)} on invoices ${a} and ${b}.`);
      expect(await stockOf(p)).toBe(985);
      await plainGives(plainFile(p, 1000), p, 1000);
    });

    it("a check without `page` (an old page, the API) answers exactly as before", async () => {
      const p = await product(50);
      await sell(p, 5, "1042");
      const res = await send(plainFile(p, 50), undefined, "?dryRun=true");
      expect(res.rows[0]).not.toHaveProperty("file");
      for (const junk of ["", "x", "{}", "[]", "null"]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await send(plainFile(p, 50), junk, "?dryRun=true")).toEqual(res);
      }
      await plainGives(plainFile(p, 50), p, 50);
    });

    it("a wrong clock on the computer doesn't shift the time", async () => {
      const p = await product(100);
      await sell(p, 5, "1043");
      const wrong = Date.now() - 400 * DAY;
      const page = JSON.stringify({ clock: wrong, saved: wrong - 10 * MIN });
      const { rows } = await send(plainFile(p, 90), page, "?dryRun=true");
      expect(rows[0].file?.figure).toBe(85);
    });

    it("sale dated yesterday, entered after the file: named, not taken off", async () => {
      const p = await product(1000);
      const no = await sell(p, 5, "1039", dayIn(ago(DAY)));
      const { rows } = await check(plainFile(p, 1000), ago(MIN));
      expect(rows[0].file?.figure).toBe(1000);
      expect(rows[0].file?.says.join(" ")).toMatch(
        new RegExp(
          `Invoice ${no}, dated \\w+ \\d+, was entered after .+\\. Its 5 pieces aren't taken off again\\.`,
        ),
      );
    });

    it("order dated today, entered after the file: taken off and listed", async () => {
      const p = await product(1000);
      const no = await sell(p, 5, "1044", dayIn(new Date()));
      const { rows } = await check(plainFile(p, 1000), ago(MIN));
      expect(rows[0].file?.figure).toBe(995);
      expect(rows[0].file?.says[0]).toContain(`5 sold since`);
      expect(rows[0].file?.says[0]).toContain(`on invoice ${no}.`);
    });

    it("receipt dated yesterday isn't added, and its bill is named", async () => {
      const p = await product(1000);
      await move({
        productId: p.id,
        type: "PURCHASE",
        quantity: 200,
        reference: "BILL-7",
        effectiveAt: ago(DAY),
      });
      const { rows } = await check(plainFile(p, 1000), ago(MIN));
      expect(rows[0].file?.figure).toBe(1000);
      expect(rows[0].file?.says.join(" ")).toMatch(
        /BILL-7, dated \w+ \d+, was entered after .+ Its 200 pieces aren't added again\./,
      );
    });

    it("counted 880 after the file: the check says when, and both figures", async () => {
      const p = await product(1000);
      await count(p, 880);
      const { rows } = await check(plainFile(p, 1000), ago(MIN));
      expect(rows[0]).toMatchObject({ status: "set", fromPieces: 880, toPieces: 1000 });
      expect(rows[0].file).toEqual({ own: "counted", figure: 880, says: [counted("880")] });
    });
  });

  describe("the time the file was saved, pressed", () => {
    it("1,000 with 15 sold since: 985; loaded twice: 985; not pressed: 1,000", async () => {
      const p = await product(1000);
      const saved = ago(10 * MIN);
      await sell(p, 15, "1050");
      const csv = plainFile(p, 1000);
      const first = await load(csv, saved, { time: true });
      expect(first.rows[0]).toMatchObject({ status: "unchanged", fromPieces: 985 });
      expect(first.updated).toBe(0); // kept, so not updated as well
      await load(csv, saved, { time: true });
      expect(await stockOf(p)).toBe(985);
      await load(csv, saved);
      expect(await stockOf(p)).toBe(1000);
      await load(csv, saved, { time: true }); // the stock file in between is not goods that moved
      expect(await stockOf(p)).toBe(985);
      await plainGives(csv, p, 1000);
    });

    it("another figure, 990, with goods sold, received and returned since", async () => {
      const p = await product(1000);
      const saved = ago(10 * MIN);
      await sell(p, 15, "1051");
      await move({ productId: p.id, type: "PURCHASE", quantity: 200, reference: "BILL-8" });
      await move({ productId: p.id, type: "RETURN", quantity: 2, reference: "RET-1" });
      const res = await load(plainFile(p, 990), saved, { time: true });
      expect(await stockOf(p)).toBe(1177);
      expect(res.rows[0].file?.says[0]).toMatch(/200 received on BILL-8, 2 returned\.$/);
      expect(res.updated).toBe(1);
      await plainGives(plainFile(p, 990), p, 990);
    });

    it("a row whose write fails gives its reason and no figure", async () => {
      const p = await product(1000);
      await move({ productId: p.id, type: "PURCHASE", quantity: 200, reference: "BILL-10" });
      const res = await load(plainFile(p, 9_999_990), ago(MIN), { time: true }); // 10,000,190 doesn't fit the column
      expect(await shelf(p)).toBe(1200);
      expect(res).toMatchObject({ updated: 0, skipped: 1 });
      expect(res.rows[0]).toMatchObject({ status: "skipped", reason: "import failed" });
      expect(res.rows[0].file?.says).toEqual([]);
    });

    it("counted yesterday, the file is older: the day is said", async () => {
      const p = await product(1000);
      const createdAt = ago(DAY);
      await move({
        productId: p.id,
        type: "ADJUSTMENT",
        target: 880,
        reference: "PRODUCT_COUNT",
        notes: "mode=REPLACE counted=880",
        createdAt,
        effectiveAt: createdAt,
      });
      const { rows } = await check(plainFile(p, 1000), ago(2 * DAY));
      expect(rows[0].file?.says).toEqual([
        expect.stringMatching(/^Counted on [A-Z][a-z]+ \d+, .+M: 880\. The file is from .+M\.$/),
      ]);
    });

    it("a count between the check and Import stays, and the result says so", async () => {
      const p = await product(1000);
      const csv = plainFile(p, 1000);
      const seen = await check(csv, ago(MIN));
      await count(p, 880);
      const res = await send(csv, imported(seen, { time: true }));
      expect(await shelf(p)).toBe(880);
      expect(res.updated).toBe(0);
      expect(res.rows[0].file).toEqual({ own: "counted", figure: 880, says: [counted("880")] });
      await plainGives(csv, p, 1000);
    });

    it("counted at the file's own figure: nothing to say, nothing to replace", async () => {
      const p = await product(1000);
      await sell(p, 15, "1072");
      await count(p, 1000);
      const { rows } = await check(plainFile(p, 1000), ago(MIN));
      expect(rows[0]).toMatchObject({ status: "unchanged", file: { own: "counted", says: [] } });
    });

    /** Decision record, "G4, amended": today's stock stays whatever changed it since; not pressed it's the file's figure. */
    const wrong = (p: P) => send(plainFile(p, 100));
    const changes: [string, ((p: P) => Promise<unknown>)[], number, string, boolean][] = [
      ["nothing else", [], 880, "880", false],
      ["15 sold", [(p) => sell(p, 15, "1070")], 865, "880, now 865", false],
      ["counted again, 870", [(p) => count(p, 870)], 870, "870", false],
      [
        "this file, put right by hand",
        [(p) => send(plainFile(p, 1000)), (p) => handFix(p, -120)],
        880,
        "880",
        true,
      ],
      ["a wrong file, put right by hand", [wrong, (p) => handFix(p, 780)], 880, "880", true],
      [
        "the same with 15 sold",
        [wrong, (p) => handFix(p, 780), (p) => sell(p, 15, "1071")],
        865,
        "880, now 865",
        true,
      ],
      ["a newer right file, 870", [(p) => send(plainFile(p, 870))], 870, "880, now 870", true],
      [
        "this file without the press",
        [(p) => send(plainFile(p, 1000))],
        1000,
        "880, now 1,000",
        true,
      ],
      ["a wrong file of 100", [wrong], 100, "880, now 100", true],
      [
        "a wrong file, 15 sold, 200 received, 5 taken out by hand",
        [
          wrong,
          (p) => sell(p, 15, "1073"),
          (p) => move({ productId: p.id, type: "PURCHASE", quantity: 200, reference: "BILL-9" }),
          (p) => handFix(p, -5),
        ],
        280,
        "880, now 280",
        true,
      ],
    ];
    it.each(changes)(
      "counted 880, then %s: today's stock stays, in any file and in an export",
      async (_name, then, now, words, changed) => {
        for (const own of [false, true]) {
          /* eslint-disable no-await-in-loop -- one story after the other */
          const p = await product(1000);
          const csv = own ? await exportOf(p) : plainFile(p, 1000);
          await count(p, 880);
          for (const step of then) await step(p);
          const seen = await check(csv, ago(MIN));
          const later = `A stock file or a correction changed it after the count. If ${now.toLocaleString("en-US")} isn't on the shelf, count it again.`;
          expect(seen.rows[0].file).toEqual({
            own: "counted",
            figure: now,
            says: [counted(words), ...(changed ? [later] : [])],
          });
          const res = await send(csv, imported(seen, { time: true }));
          expect(await shelf(p)).toBe(now);
          expect(res.updated).toBe(0);
          await send(csv, imported(seen, { own: [2] })); // "Leave it", for this row only
          expect(await shelf(p)).toBe(now);
          await send(csv, imported(seen, {}));
          expect(await shelf(p)).toBe(1000);
          await plainGives(csv, p, 1000);
          /* eslint-enable no-await-in-loop */
        }
      },
    );

    it("a sale that commits between the check and Import is taken off too", async () => {
      const p = await product(1000);
      const seen = await check(plainFile(p, 1000), ago(MIN));
      await sell(p, 15, "1052");
      await send(plainFile(p, 1000), imported(seen, { time: true }));
      expect(await stockOf(p)).toBe(985);
    });

    it("a sale and a receipt dated yesterday move nothing; one dated today is taken off", async () => {
      const p = await product(1000);
      const saved = ago(MIN);
      await sell(p, 5, "1053", dayIn(ago(DAY)));
      const at = ago(DAY);
      await move({ productId: p.id, type: "PURCHASE", quantity: 200, effectiveAt: at });
      await sell(p, 7, "1054", dayIn(new Date()));
      await load(plainFile(p, 1000), saved, { time: true });
      expect(await stockOf(p)).toBe(993);
      await plainGives(plainFile(p, 1000), p, 1000);
    });

    it("a correction by hand isn't in the figure, and the row says so", async () => {
      const p = await product(1000);
      await handFix(p, -2);
      const { rows } = await check(plainFile(p, 1000), ago(MIN));
      expect(rows[0].file?.figure).toBe(1000);
      expect(rows[0].file?.says.join(" ")).toMatch(
        /A correction of -2 by hand after .+ isn't in this figure\./,
      );
    });
  });

  describe("RouteFlow's own export", () => {
    it("loaded back unchanged changes nothing; Keep 1,000 sets that row only", async () => {
      const [p, q, still] = [await product(1000), await product(1000), await product(40)];
      const csv = await exportOf(p, q, still);
      await sell(p, 15, "1060");
      await sell(q, 15, "1061");
      const seen = await check(csv, ago(0));
      expect(seen.rows.map((r) => r.file?.own)).toEqual(["goods", "goods", "goods"]);
      const row = seen.rows.find((r) => r.productId === p.id)!;
      expect(row.file?.says).toEqual([
        expect.stringMatching(
          /^The file says 1,000, the same as when it was exported\. Stock will be 985: 15 sold since .+ on invoice 1060-\d+\. Are 1,000 on the shelf now\?$/,
        ),
      ]);
      await load(csv, ago(0), { time: true });
      await load(csv, ago(0));
      expect([await stockOf(p), await stockOf(q), await stockOf(still)]).toEqual([985, 985, 40]);
      await load(csv, ago(0), { own: [row.row] });
      expect([await stockOf(p), await stockOf(q), await stockOf(still)]).toEqual([1000, 985, 40]);
      await plainGives(csv, q, 1000);
    });

    it("a sale between the check and Import stays off as well", async () => {
      const p = await product(1000);
      const csv = await exportOf(p);
      const seen = await check(csv, ago(0));
      await sell(p, 15, "1062");
      await send(csv, imported(seen, {}));
      expect(await stockOf(p)).toBe(985);
    });

    it("a figure typed into the export, not pressed: the figure", async () => {
      const p = await product(1000);
      const csv = (await exportOf(p)).replace(",1000,", ",970,");
      await sell(p, 15, "1063");
      await load(csv, ago(0));
      expect(await stockOf(p)).toBe(970);
      await plainGives(csv, p, 970);
    });

    it.each([
      ["a wrong stock file", (p: P) => send(plainFile(p, 100)), 100],
      ["a correction by hand", (p: P) => handFix(p, -120), 880],
    ])("after %s the old export is the way back; Leave it stays", async (_name, wrong, now) => {
      const p = await product(1000);
      const csv = await exportOf(p);
      await wrong(p);
      const seen = await check(csv, ago(0));
      expect(seen.rows[0].file?.own).toBe("corrected");
      expect(seen.rows[0].file?.says[0]).toContain(
        `Stock was counted or corrected since: it's ${now}.`,
      );
      await load(csv, ago(0), { own: [2] });
      expect(await stockOf(p)).toBe(now);
      await load(csv, ago(0));
      expect(await stockOf(p)).toBe(1000);
      await plainGives(csv, p, 1000);
    });

    it("counted 880 after the export, then saved again in Excel: the row nobody touched keeps the count", async () => {
      const p = await product(1000);
      const csv = await exportOf(p);
      await count(p, 880);
      const seen = await check(csv, ago(0));
      expect(seen.rows[0].file).toEqual({ own: "counted", figure: 880, says: [counted("880")] });
      await send(csv, imported(seen, { time: true }));
      expect(await shelf(p)).toBe(880);
      await send(csv, imported(seen, {}));
      expect(await shelf(p)).toBe(1000);
      await plainGives(csv, p, 1000);
    });

    it("saved again in Excel: the text stays; a changed or empty time cell gives today's result", async () => {
      const p = await product(1000);
      const csv = await exportOf(p);
      await sell(p, 15, "1064");
      const cut = csv.trimEnd().lastIndexOf(",");
      for (const cellText of ["12/28/2026 8:14", ""]) {
        // eslint-disable-next-line no-await-in-loop
        await load(`${csv.slice(0, cut)},${cellText}\r\n`, ago(0));
        // eslint-disable-next-line no-await-in-loop
        expect(await stockOf(p)).toBe(1000);
      }
    });
  });
});
