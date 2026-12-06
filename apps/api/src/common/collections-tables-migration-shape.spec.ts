import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import {
  COLLECTION_ENTRY_KIND_VALUES,
  COLLECTION_OUTCOME_VALUES,
  CONTACT_CHANNEL_VALUES,
} from "@routeflow/types/api/enums";

/**
 * Sitting 2 collections tables (SA-1313 + A1, SA-1316, W-1491 R1): one additive folder.
 *   new types   CollectionEntryKind, CollectionOutcome, ContactChannel (every group-N value declared now)
 *   new tables  CollectionEntry, InvoiceFollowUpState, CustomerCollectionState (finance), StaffAlertDay (platform),
 *               PaymentReviewDismissal (finance)
 *   existing    "InvoicePayment" gains disputedAt / disputedById / disputeReason: nullable, no default, LAST in the file
 * Every new table carries "tenantId" TEXT NOT NULL with a RESTRICT FK to "Tenant", and every plain index leads on it
 * except "CollectionEntry"("customerId") / ("invoiceId"), the FK-support indexes for the RESTRICT checks (R-471).
 * Collection rows hold RESTRICT FKs into "Customer" / "Invoice" (SA-1313: never Cascade); a dismissal cascades from its
 * payment (a staff mark never blocks a payment delete).
 */
const FOLDER = "20261206000100_collections_tables";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "prisma", "migrations");
const SCHEMA_DIR = join(__dirname, "..", "..", "prisma", "schema");
const NEW_TABLES = [
  "CollectionEntry",
  "InvoiceFollowUpState",
  "CustomerCollectionState",
  "StaffAlertDay",
  "PaymentReviewDismissal",
];

const sql = readFileSync(join(MIGRATIONS_DIR, FOLDER, "migration.sql"), "utf8");
const executable = sql
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const statements = squash(executable)
  .split(/;(?=(?:[^']*'[^']*')*[^']*$)/)
  .map((s) => s.trim())
  .filter(Boolean)
  .filter((s) => s !== "BEGIN" && s !== "COMMIT" && !s.startsWith("SET LOCAL lock_timeout"));
const schemaText = readdirSync(SCHEMA_DIR)
  .filter((f) => f.endsWith(".prisma"))
  .map((f) => readFileSync(join(SCHEMA_DIR, f), "utf8"))
  .join("\n");
const model = (name: string) =>
  schemaText.match(new RegExp(`^model ${name} \\{[\\s\\S]*?^\\}`, "m"))?.[0] ?? "";
const createTable = (name: string) =>
  statements.find((s) => s.startsWith(`CREATE TABLE "${name}"`)) ?? "";

describe("Sitting 2 collections tables: the migration folder", () => {
  it("sorts after the previous newest migration and owns its timestamp", () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((n) => n !== "migration_lock.toml");
    expect(FOLDER > "20261129000400_invoice_line_grouping").toBe(true);
    expect(all.filter((n) => n.startsWith("20261206000100"))).toEqual([FOLDER]);
  });

  it("is one bounded transaction", () => {
    expect((executable.match(/^BEGIN;/gm) ?? []).length).toBe(1);
    expect((executable.match(/^COMMIT;/gm) ?? []).length).toBe(1);
    expect(executable).toContain("SET LOCAL lock_timeout = '5s'");
  });

  it("states the lock profile, the deploy order and the rollback in its header", () => {
    expect(sql).toMatch(/LOCK PROFILE/);
    expect(sql).toMatch(/DEPLOY ORDER \(L-184\)/);
    expect(sql).toMatch(/Rollback/);
  });

  it("is additive: nothing dropped, renamed, rewritten, back-filled or altered in place", () => {
    expect(executable).not.toMatch(
      /\bDROP\b|\bTRUNCATE\b|^\s*(UPDATE|DELETE|INSERT)\b|ALTER COLUMN|\bRENAME\b|ALTER TYPE/im,
    );
  });

  it("creates exactly the three enum types, each with the mirrored values in order", () => {
    const types = statements.filter((s) => s.startsWith("CREATE TYPE"));
    const values = (list: readonly string[]) => list.map((v) => `'${v}'`).join(", ");
    expect(types).toEqual([
      `CREATE TYPE "CollectionEntryKind" AS ENUM (${values(COLLECTION_ENTRY_KIND_VALUES)})`,
      `CREATE TYPE "CollectionOutcome" AS ENUM (${values(COLLECTION_OUTCOME_VALUES)})`,
      `CREATE TYPE "ContactChannel" AS ENUM (${values(CONTACT_CHANNEL_VALUES)})`,
    ]);
    expect(COLLECTION_ENTRY_KIND_VALUES).toContain("STATEMENT_SENT"); // SA-1313 A1
  });

  it("creates exactly the five new tables", () => {
    const tables = statements
      .filter((s) => s.startsWith("CREATE TABLE"))
      .map((s) => /CREATE TABLE "(\w+)"/.exec(s)![1]);
    expect(tables.sort()).toEqual([...NEW_TABLES].sort());
  });

  it.each(NEW_TABLES)("%s: tenantId is NOT NULL with a RESTRICT foreign key to Tenant", (table) => {
    expect(createTable(table)).toContain(`"tenantId" TEXT NOT NULL`);
    expect(statements).toContain(
      `ALTER TABLE "${table}" ADD CONSTRAINT "${table}_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE`,
    );
  });

  it("collection rows RESTRICT into Customer and Invoice; a dismissal CASCADES from its payment", () => {
    const fk = (table: string, col: string, target: string, onDelete: string) =>
      `ALTER TABLE "${table}" ADD CONSTRAINT "${table}_${col}_fkey" FOREIGN KEY ("${col}") REFERENCES "${target}"("id") ON DELETE ${onDelete} ON UPDATE CASCADE`;
    expect(statements).toEqual(
      expect.arrayContaining([
        fk("CollectionEntry", "customerId", "Customer", "RESTRICT"),
        fk("CollectionEntry", "invoiceId", "Invoice", "RESTRICT"),
        fk("InvoiceFollowUpState", "invoiceId", "Invoice", "RESTRICT"),
        fk("CustomerCollectionState", "customerId", "Customer", "RESTRICT"),
        fk("PaymentReviewDismissal", "paymentId", "InvoicePayment", "CASCADE"),
        fk("PaymentReviewDismissal", "advancePaymentId", "AdvancePayment", "CASCADE"),
      ]),
    );
    expect(executable).not.toMatch(/"(Customer|Invoice)"\("id"\) ON DELETE CASCADE/);
  });

  it("every plain index leads on tenantId, except the two FK-support indexes the RESTRICT checks need", () => {
    // R-471 delta: an Invoice / Customer delete checks RESTRICT against the ever-growing log; without a leading
    // customerId / invoiceId index that check seq-scans it, and adding one later on a big table needs CONCURRENTLY.
    const fkSupport = [
      `CREATE INDEX "PaymentReviewDismissal_paymentId_idx" ON "PaymentReviewDismissal"("paymentId")`,
      `CREATE INDEX "PaymentReviewDismissal_advancePaymentId_idx" ON "PaymentReviewDismissal"("advancePaymentId")`,
      `CREATE INDEX "CollectionEntry_customerId_idx" ON "CollectionEntry"("customerId")`,
      `CREATE INDEX "CollectionEntry_invoiceId_idx" ON "CollectionEntry"("invoiceId")`,
    ];
    const indexes = statements.filter((s) => s.startsWith("CREATE INDEX"));
    expect(indexes).toEqual(expect.arrayContaining(fkSupport));
    const tenantLed = indexes.filter((s) => !fkSupport.includes(s));
    expect(tenantLed).toHaveLength(6);
    for (const s of tenantLed) expect(s).toMatch(/ON "\w+"\("tenantId"/);
  });

  it("the uniques are the ruled keys", () => {
    const uniques = statements
      .filter((s) => s.startsWith("CREATE UNIQUE INDEX"))
      .map((s) => /ON ("\w+"\(.*?\))( WHERE .*)?$/.exec(s)!.slice(1).join(""));
    expect(uniques.sort()).toEqual(
      [
        `"CustomerCollectionState"("customerId")`,
        `"InvoiceFollowUpState"("invoiceId")`,
        `"PaymentReviewDismissal"("tenantId", "advancePaymentId", "category") WHERE "advancePaymentId" IS NOT NULL`,
        `"PaymentReviewDismissal"("tenantId", "paymentId", "category") WHERE "paymentId" IS NOT NULL`,
        `"StaffAlertDay"("tenantId", "kind", "forDay")`,
      ].sort(),
    );
  });

  it("the CHECKs bound the note and guard the promise amount (not NaN, above zero)", () => {
    for (const s of [
      `CONSTRAINT "CollectionEntry_note_length" CHECK (char_length("note") <= 1000)`,
      `CONSTRAINT "CollectionEntry_promiseAmount_valid" CHECK ("promiseAmount" IS NULL OR ("promiseAmount" <> 'NaN'::numeric AND "promiseAmount" > 0))`,
      `CONSTRAINT "PaymentReviewDismissal_one_target" CHECK (num_nonnulls("paymentId", "advancePaymentId") = 1)`,
      `CONSTRAINT "InvoiceFollowUpState_lastNote_length" CHECK ("lastNote" IS NULL OR char_length("lastNote") <= 1000)`,
      `CONSTRAINT "InvoiceFollowUpState_promiseAmount_valid" CHECK ("promiseAmount" IS NULL OR ("promiseAmount" <> 'NaN'::numeric AND "promiseAmount" > 0))`,
    ]) {
      expect(squash(executable)).toContain(s);
    }
  });

  it("the only existing table touched is InvoicePayment: three nullable columns, no default, last in the file", () => {
    const touched = statements.filter(
      (s) =>
        s.startsWith("ALTER TABLE") && !NEW_TABLES.some((t) => s.startsWith(`ALTER TABLE "${t}"`)),
    );
    expect(touched).toEqual([
      `ALTER TABLE "InvoicePayment" ADD COLUMN "disputedAt" TIMESTAMP(3), ADD COLUMN "disputedById" TEXT, ADD COLUMN "disputeReason" TEXT`,
    ]);
    expect(statements[statements.length - 1]).toBe(touched[0]);
  });
});

describe("Sitting 2 collections tables: the schema folder", () => {
  it.each(NEW_TABLES)(
    "%s exists with a required tenantId and a Restrict Tenant relation",
    (name) => {
      const m = model(name);
      expect(m).not.toBe("");
      expect(m).toMatch(/^\s+tenantId\s+String\s*$/m);
      expect(m).toMatch(
        /tenant\s+Tenant\s+@relation\(fields: \[tenantId\], references: \[id\], onDelete: Restrict\)/,
      );
    },
  );

  it("collection relations into Customer and Invoice are Restrict, never Cascade (SA-1313)", () => {
    for (const name of ["CollectionEntry", "InvoiceFollowUpState", "CustomerCollectionState"]) {
      const rel = model(name)
        .split("\n")
        .filter((l) => /\s(Customer|Invoice)\??\s+@relation/.test(l));
      expect(rel.length).toBeGreaterThan(0);
      for (const l of rel) expect(l).toMatch(/onDelete: Restrict/);
    }
  });

  it("InvoicePayment's dispute fields are optional with no default", () => {
    const m = model("InvoicePayment");
    expect(m).toMatch(/^\s+disputedAt\s+DateTime\?\s*$/m);
    expect(m).toMatch(/^\s+disputedById\s+String\?\s*$/m);
    expect(m).toMatch(/^\s+disputeReason\s+String\?\s*$/m);
  });
});
