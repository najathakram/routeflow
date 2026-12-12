/**
 * IF-3a (PR 4), real Postgres: an admin uploads the old system's open invoices and unapplied credits; they are staged as
 * one LegacySalesDocument each (staging only: nothing posts, no customer is made) with a reconcile and issue rows. Every
 * row is synthetic (`acme`); tenants are throwaway `qa-a3-*` tenants. Each case names its wrong value.
 */
import { createHash } from "crypto";
import { describeDb } from "../../common/testing/db-spec";
import { makeStageHarness, type StageHarness } from "../testing/stage-db-harness";
import { csvCell } from "../testing/synthetic-sales-file";
import { OpeningItemsService } from "./opening-items.service";

const HEADERS = ["Customer", "Number", "Date", "Due Date", "Open Balance", "Original Amount"];
const csv = (rows: string[][]) =>
  Buffer.from([HEADERS, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n");
const A1001 = ["Acme Foods", "1001", "9/15/2026", "10/15/2026", "75.00", "100.00"];
const A1002 = ["Acme Foods", "1002", "11/3/2026", "12/3/2026", "50.00", ""];
const BCM7 = ["Acme Market", "CM-7", "10/1/2026", "", "-40.00", ""];

describeDb("IF-3a opening items: stage and reconcile (real Postgres)", () => {
  let h: StageHarness;
  let svc: OpeningItemsService;
  let mode = "on";
  const env = process.env.LEGACY_IMPORT_ENABLED;
  const made: { tenantId: string; userIds: string[] }[] = [];

  beforeAll(async () => {
    process.env.LEGACY_IMPORT_ENABLED = "true";
    h = await makeStageHarness("oi");
    svc = new OpeningItemsService(h.svc, { getEffectiveMode: async () => mode } as any);
  }, 120_000);
  afterAll(async () => {
    process.env.LEGACY_IMPORT_ENABLED = env;
    for (const m of made) {
      // eslint-disable-next-line no-await-in-loop
      await h.prisma.importExternalRef.deleteMany({ where: { tenantId: m.tenantId } });
      // eslint-disable-next-line no-await-in-loop
      await h.prisma.customer.deleteMany({ where: { tenantId: m.tenantId } });
      // eslint-disable-next-line no-await-in-loop
      await h.prisma.user.deleteMany({ where: { id: { in: m.userIds } } });
    }
    await h?.dispose();
  }, 120_000);
  beforeEach(() => {
    mode = "on";
    process.env.LEGACY_IMPORT_ENABLED = "true";
  });

  /** A tenant with customers "Acme Foods", "Acme Market" and "Acme Corner" (C has nothing open). */
  async function tenant(tag: string, timezone?: string, confirm = true): Promise<string> {
    const T = await h.tenant(tag);
    if (timezone) await (h.prisma as any).tenantConfig.create({ data: { tenantId: T, timezone } });
    const userIds: string[] = [];
    for (const name of ["Acme Foods", "Acme Market", "Acme Corner"]) {
      const slug = `${tag}-${name.replace(/\W/g, "").toLowerCase()}-${T.slice(0, 6)}`;
      // eslint-disable-next-line no-await-in-loop
      const u = await h.prisma.user.create({
        data: { email: `${slug}@example.test`, username: slug, role: "CUSTOMER", tenantId: T },
      });
      userIds.push(u.id);
      // eslint-disable-next-line no-await-in-loop
      const c = await h.prisma.customer.create({
        data: { userId: u.id, businessName: name, contactName: "Tester", tenantId: T },
      });
      // C8: a customer binds only through a confirmed binding, so the fixtures carry one per customer
      if (confirm) {
        // eslint-disable-next-line no-await-in-loop
        await h.prisma.importExternalRef.create({
          data: {
            tenantId: T,
            entityType: "CUSTOMER",
            entityId: c.id,
            externalSource: "quickbooks",
            externalId: name,
            confirmedAt: new Date(),
          },
        });
      }
    }
    made.push({ tenantId: T, userIds });
    return T;
  }
  const upload = (T: string, rows: string[][], o: { cutoverDate?: string; source?: any } = {}) =>
    h.as(T, () =>
      svc.upload(
        "acme-user",
        { cutoverDate: o.cutoverDate ?? "2026-11-30", source: o.source, dateOrder: "MDY" },
        {
          bytes: csv(rows),
          fileName: "acme-open-items.csv",
        },
      ),
    );
  const docs = (T: string) =>
    h.prisma.legacySalesDocument.findMany({
      where: { tenantId: T },
      orderBy: { sourceKey: "asc" },
    });
  const issues = (batchId: string) =>
    h.prisma.legacyImportIssue.findMany({ where: { batchId }, orderBy: { physicalLine: "asc" } });
  const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

  it("a contradicting file carries the conflict code, not the ask code (R-2577 B2)", async () => {
    const T = await tenant("dc");
    await expect(
      h.as(T, () =>
        svc.upload(
          "acme-user",
          { cutoverDate: "2026-11-30" },
          {
            bytes: csv([
              ["Acme Foods", "5101", "25/03/2026", "", "10.00", ""],
              ["Acme Foods", "5102", "03/25/2026", "", "10.00", ""],
            ]),
            fileName: "a.csv",
          },
        ),
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: "LEGACY_IMPORT_DATE_CONFLICT" }),
    });
  });

  it("a date-order block carries its own code, not the generic invalid-file code (R-2571 N2)", async () => {
    const T = await tenant("do");
    await expect(
      h.as(T, () =>
        svc.upload(
          "acme-user",
          { cutoverDate: "2026-11-30" },
          {
            bytes: csv([["Acme Foods", "5001", "01/02/2026", "", "10.00", ""]]),
            fileName: "a.csv",
          },
        ),
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: "LEGACY_IMPORT_DATE_ORDER" }),
    });
  });

  it("A has 1001 and 1002, B has credit CM-7 of 40.00, C has nothing: 2 INVOICE rows, 1 CREDIT_MEMO, reconciled", async () => {
    const T = await tenant("abc");
    const out = await upload(T, [A1001, A1002, BCM7]);
    const rows = await docs(T);
    expect(
      rows.map((r) => [
        r.kind,
        r.sourceNumber,
        r.sourceKey,
        day(r.docDate),
        day(r.dueDate),
        Number(r.sourceBalance),
      ]),
    ).toEqual([
      ["INVOICE", "1001", "untyped+:1001", "2026-09-15", "2026-10-15", 75],
      ["INVOICE", "1002", "untyped+:1002", "2026-11-03", "2026-12-03", 50],
      ["CREDIT_MEMO", "CM-7", "untyped-:cm-7", "2026-10-01", null, 40],
    ]);
    const id = async (n: string) =>
      (await h.prisma.customer.findFirstOrThrow({ where: { tenantId: T, businessName: n } })).id;
    expect(rows.map((r) => [r.sourceNumber, r.customerId])).toEqual([
      ["1001", await id("Acme Foods")],
      ["1002", await id("Acme Foods")],
      ["CM-7", await id("Acme Market")],
    ]);
    const side = { debit: 125, credit: 40, net: 85 };
    expect(out.reconcile.overall).toEqual({ source: side, staged: side, matches: true });
    expect(out.reconcile.customers.map((c: any) => c.customer)).toEqual([
      "Acme Foods",
      "Acme Market",
    ]);
    expect(out.notice).toBe(
      "Ready to review. Nothing is in your books yet. Check the held items, then post from the Balances step.",
    );
    // read back later: the stored source totals give the same reconcile
    const again = await h.as(T, () => svc.summary(out.batchId));
    expect(again.reconcile).toEqual(out.reconcile);
  });

  it("an identical re-upload adds 0 rows", async () => {
    const T = await tenant("same");
    const first = await upload(T, [A1001, A1002, BCM7]);
    const second = await upload(T, [A1001, A1002, BCM7]);
    expect(second.batchId).toBe(first.batchId); // one live opening batch per tenant
    expect(await docs(T)).toHaveLength(3);
  });

  it("a re-upload with 1001 at 70.00 leaves 1 row for 1001 at 70.00 and a changed issue", async () => {
    const T = await tenant("changed");
    await upload(T, [A1001, A1002, BCM7]);
    const out = await upload(T, [[...A1001.slice(0, 4), "70.00", "100.00"], A1002, BCM7]);
    const rows = (await docs(T)).filter((r) => r.sourceNumber === "1001");
    expect(rows.map((r) => Number(r.sourceBalance))).toEqual([70]);
    expect(out.reconcile.overall.staged.debit).toBe(120);
    const changed = (await issues(out.batchId)).filter((i) => i.code === "OPEN_ITEM_CHANGED");
    expect(changed.map((i) => [i.severity, i.sourceDocKey])).toEqual([
      ["WARNING", "untyped+:1001"],
    ]);
  });

  it("document 1001 twice in one file is an ERROR with neither row staged", async () => {
    const T = await tenant("dup");
    const out = await upload(T, [A1001, A1002, [...A1001.slice(0, 4), "5.00", ""]]);
    expect((await docs(T)).map((r) => r.sourceNumber)).toEqual(["1002"]);
    const dup = (await issues(out.batchId)).filter((i) => i.code === "OPEN_ITEM_DUPLICATE");
    expect(dup.map((i) => i.severity)).toEqual(["ERROR", "ERROR"]);
    expect(out.reconcile.overall.matches).toBe(false);
  });

  describe("W-1437 live holder: a file another current import holds is refused (SA-1338 guard 3)", () => {
    const sha = (rows: string[][]) => createHash("sha256").update(csv(rows)).digest("hex");

    it("refuses a file whose sha a live import of the tenant holds, naming that import, and stages nothing", async () => {
      const T = await tenant("holder");
      const other = await h.seedBatch(T, { status: "STAGED" });
      await h.seedFile(T, other, { sha: sha([A1001, A1002]) });
      await expect(upload(T, [A1001, A1002])).rejects.toMatchObject({
        response: expect.objectContaining({
          code: "LEGACY_IMPORT_DUPLICATE_FILE",
          batchId: other,
        }),
      });
      expect(await docs(T)).toEqual([]);
      expect(await h.prisma.legacyImportBatch.count({ where: { tenantId: T } })).toBe(1);
    });

    it("a discarded or failed holder does not refuse, and neither does another tenant's file", async () => {
      const T = await tenant("holder-dead");
      for (const status of ["DISCARDED", "FAILED"]) {
        // eslint-disable-next-line no-await-in-loop
        const b = await h.seedBatch(T, { status });
        // eslint-disable-next-line no-await-in-loop
        await h.seedFile(T, b, { sha: sha([A1001]) });
      }
      const U = await tenant("holder-other");
      const ub = await h.seedBatch(U, { status: "STAGED" });
      await h.seedFile(U, ub, { sha: sha([A1001]) });
      expect((await upload(T, [A1001])).staged).toBe(1);
    });

    it("the same file again into the tenant's own opening batch is a re-upload, not a holder", async () => {
      const T = await tenant("holder-self");
      await upload(T, [A1001]);
      expect((await upload(T, [A1001])).staged).toBe(1);
    });
  });

  it("R-793 F1: held rows with money stay a gap after the stored read-back (blank customer, bad Original Amount)", async () => {
    const T = await tenant("held-gap");
    const out = await upload(T, [
      ["Acme Foods", "1001", "9/1/2026", "10/1/2026", "100.00", ""],
      ["", "1002", "9/2/2026", "10/2/2026", "50.00", ""],
      ["Acme Market", "1003", "9/3/2026", "10/3/2026", "30.00", "abc"],
    ]);
    expect((await docs(T)).map((r) => r.sourceNumber)).toEqual(["1001"]);
    expect(out.reconcile.overall.source.debit).toBe(180);
    expect(out.reconcile.overall.staged.debit).toBe(100);
    expect(out.reconcile.overall.matches).toBe(false);
    const again = await h.as(T, () => svc.summary(out.batchId));
    expect(again.reconcile).toEqual(out.reconcile);
  });

  it("one live exact hit is a candidate, not a binding", async () => {
    const T = await tenant("cand", undefined, false);
    const out = await upload(T, [A1001]);
    expect((await docs(T)).map((r) => [r.sourceNumber, r.customerId])).toEqual([["1001", null]]);
    const cand = (await issues(out.batchId)).filter((i) => i.code === "CANDIDATE_EXACT");
    expect(cand.map((i) => i.severity)).toEqual(["WARNING"]);
  });

  it("an unconfirmed binding does not bind", async () => {
    const T = await tenant("unconf", undefined, false);
    const c = await h.prisma.customer.findFirstOrThrow({
      where: { tenantId: T, businessName: "Acme Foods" },
    });
    // the old migration flow writes refs with no confirmation stamp (ExternalRefService.record)
    await h.prisma.importExternalRef.create({
      data: {
        tenantId: T,
        entityType: "CUSTOMER",
        entityId: c.id,
        externalSource: "quickbooks",
        externalId: "Acme Foods",
        confirmedAt: null,
      },
    });
    const out = await upload(T, [A1001]);
    expect((await docs(T)).map((r) => [r.sourceNumber, r.customerId])).toEqual([["1001", null]]);
    const cand = (await issues(out.batchId)).filter((i) => i.code === "CANDIDATE_EXACT");
    expect(cand).toHaveLength(1);
  });

  it("a confirmed binding from another source does not bind", async () => {
    const T = await tenant("othersrc", undefined, false);
    const c = await h.prisma.customer.findFirstOrThrow({
      where: { tenantId: T, businessName: "Acme Foods" },
    });
    await h.prisma.importExternalRef.create({
      data: {
        tenantId: T,
        entityType: "CUSTOMER",
        entityId: c.id,
        externalSource: "zoho",
        externalId: "Acme Foods",
        confirmedAt: new Date(),
      },
    });
    await upload(T, [A1001]);
    expect((await docs(T)).map((r) => [r.sourceNumber, r.customerId])).toEqual([["1001", null]]);
  });

  it("the binding decides, not the name: Acme Foods bound to Acme Corner stages on Acme Corner", async () => {
    const T = await tenant("decides", undefined, false);
    const corner = await h.prisma.customer.findFirstOrThrow({
      where: { tenantId: T, businessName: "Acme Corner" },
    });
    await h.prisma.importExternalRef.create({
      data: {
        tenantId: T,
        entityType: "CUSTOMER",
        entityId: corner.id,
        externalSource: "quickbooks",
        externalId: "Acme Foods",
        confirmedAt: new Date(),
      },
    });
    await upload(T, [A1001]);
    expect((await docs(T)).map((r) => [r.sourceNumber, r.customerId])).toEqual([
      ["1001", corner.id],
    ]);
  });

  it("a deleted or walk-in namesake never binds", async () => {
    const T = await tenant("ghost");
    await h.prisma.customer.updateMany({
      where: { tenantId: T, businessName: "Acme Foods" },
      data: { deletedAt: new Date() },
    });
    await h.prisma.customer.updateMany({
      where: { tenantId: T, businessName: "Acme Market" },
      data: { isWalkIn: true },
    });
    const out = await upload(T, [A1001, BCM7]);
    expect((await docs(T)).map((r) => [r.sourceNumber, r.customerId])).toEqual([
      ["1001", null],
      ["CM-7", null],
    ]);
    const codes = (await issues(out.batchId)).map((i) => i.code);
    expect(codes.filter((c) => c === "UNKNOWN_CUSTOMER")).toHaveLength(2);
  });

  it("an unknown customer is an issue row and no customer is made", async () => {
    const T = await tenant("unknown");
    const before = await h.prisma.customer.count({ where: { tenantId: T } });
    const out = await upload(T, [["Acme Nowhere", "2001", "9/1/2026", "10/1/2026", "12.00", ""]]);
    expect(await h.prisma.customer.count({ where: { tenantId: T } })).toBe(before);
    const rows = await docs(T);
    expect(rows.map((r) => [r.sourceNumber, r.customerId])).toEqual([["2001", null]]);
    const unknown = (await issues(out.batchId)).filter((i) => i.code === "UNKNOWN_CUSTOMER");
    expect(unknown).toHaveLength(1);
  });

  it("an open balance of 10.005 is an ERROR issue, never a staged 10.01 or 10.00", async () => {
    const T = await tenant("cents");
    const out = await upload(T, [["Acme Foods", "1003", "9/1/2026", "10/1/2026", "10.005", ""]]);
    expect(await docs(T)).toHaveLength(0);
    const bad = (await issues(out.batchId)).filter((i) => i.code === "BAD_MONEY");
    expect(bad.map((i) => i.severity)).toEqual(["ERROR"]);
  });

  it("a document dated 2026-09-15 in a tenant on America/Chicago stores the day 2026-09-15", async () => {
    const T = await tenant("zone", "America/Chicago");
    await h.as(T, () =>
      svc.upload("acme-user", {}, { bytes: csv([A1001]), fileName: "acme-open-items.csv" }),
    );
    const [row] = await docs(T);
    expect(day(row!.docDate)).toBe("2026-09-15");
  });

  it("a document dated after the cutover day is an ERROR issue and is not staged", async () => {
    const T = await tenant("cutover");
    const out = await upload(T, [A1001, A1002], { cutoverDate: "2026-10-31" });
    expect((await docs(T)).map((r) => r.sourceNumber)).toEqual(["1001"]);
    const after = (await issues(out.batchId)).filter((i) => i.code === "AFTER_CUTOVER");
    expect(after.map((i) => i.severity)).toEqual(["ERROR"]);
  });

  it("a blank due date is a WARNING and the due date stays null", async () => {
    const T = await tenant("due");
    const out = await upload(T, [BCM7]);
    const [row] = await docs(T);
    expect(row!.dueDate).toBeNull();
    const blank = (await issues(out.batchId)).filter((i) => i.code === "BLANK_DUE_DATE");
    expect(blank.map((i) => i.severity)).toEqual(["WARNING"]);
  });

  it("an item with open balance 0.00 is counted and skipped, never a 0.00 document", async () => {
    const T = await tenant("zero");
    const out = await upload(T, [
      A1001,
      ["Acme Foods", "1009", "9/1/2026", "10/1/2026", "0.00", ""],
    ]);
    expect((await docs(T)).map((r) => r.sourceNumber)).toEqual(["1001"]);
    expect(out.zeroSkipped).toBe(1);
  });

  it("nothing posts: no invoice, credit note, advance payment, payment, stock movement or email", async () => {
    const T = await tenant("posts");
    const counts = () =>
      Promise.all([
        h.prisma.invoice.count({ where: { tenantId: T } }),
        h.prisma.creditNote.count({ where: { tenantId: T } }),
        h.prisma.advancePayment.count({ where: { tenantId: T } }),
        h.prisma.invoicePayment.count({ where: { tenantId: T } }),
        h.prisma.stockMovement.count({ where: { tenantId: T } }),
        h.prisma.emailDelivery.count({ where: { tenantId: T } }),
      ]);
    const before = await counts();
    await upload(T, [A1001, A1002, BCM7]);
    expect(await counts()).toEqual(before);
  });

  it("the switch off is a 404: env off with the key on, and env on with the key unset", async () => {
    const T = await tenant("switch");
    process.env.LEGACY_IMPORT_ENABLED = "false";
    await expect(upload(T, [A1001])).rejects.toMatchObject({ status: 404 });
    process.env.LEGACY_IMPORT_ENABLED = "true";
    mode = "unset";
    await expect(upload(T, [A1001])).rejects.toMatchObject({ status: 404 });
    expect(await docs(T)).toHaveLength(0);
  });

  it("tenant B reads tenant A's opening batch: 404", async () => {
    const TA = await tenant("ta");
    const TB = await tenant("tb");
    const out = await upload(TA, [A1001]);
    await expect(h.as(TB, () => svc.summary(out.batchId))).rejects.toMatchObject({ status: 404 });
  });
});
