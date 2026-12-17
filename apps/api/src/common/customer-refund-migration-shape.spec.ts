import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { CustomerRefundSourceKind, CustomerRefundStatus } from "@prisma/client";

/**
 * SA-1552 PR0 (one refund model), DB Sitting 3: two new enums and the new "CustomerRefund" table in one additive folder.
 * One transaction creates the types, the table, its seven CHECKs (plain: the table is new and empty), the indexes and the FKs.
 * No existing table or type is altered. Pins the SQL text.
 */
const FOLDER = "20261209120000_customer_refund";
const MIGRATIONS_DIR = join(__dirname, "..", "..", "prisma", "migrations");
const sql = readFileSync(join(MIGRATIONS_DIR, FOLDER, "migration.sql"), "utf8");
const executable = sql
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const tx1 = executable;

const CHECKS = [
  "CustomerRefund_amount_positive_chk",
  "CustomerRefund_amount_not_nan",
  "CustomerRefund_threshold_not_nan_chk",
  "CustomerRefund_source_matches_kind_chk",
  "CustomerRefund_tender_not_credit_chk",
  "CustomerRefund_tender_known_chk",
  "CustomerRefund_paid_has_date_chk",
];

describe("SA-1552 PR0 CustomerRefund migration folder", () => {
  it("sorts after the newest earlier migration and owns its timestamp", () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((n) => n !== "migration_lock.toml");
    expect(FOLDER > "20261129000400_invoice_line_grouping").toBe(true);
    // Sitting 3 order: after every Sitting 2 folder (last 20261201000900) and after #4675's two (W-1477 S2b), whose
    // 20261202000100 this folder first collided with.
    expect(FOLDER > "20261201000900_counter_group_stamp").toBe(true);
    expect(FOLDER > "20261202000100_po_lifecycle_timestamps").toBe(true);
    expect(all.filter((n) => n.startsWith("20261209120000"))).toEqual([FOLDER]);
    // Re-cut order: after the newest folder the original cut collided with, and after every folder cut before it
    // (later sittings add newer folders, so "newest of all" cannot hold past the next migration).
    expect(FOLDER > "20261207163025_legacy_import_provenance_alias_kind_control").toBe(true);
    for (const other of all.filter((n) => n !== FOLDER && n < "20261210"))
      expect(FOLDER > other).toBe(true);
    expect(sql).not.toContain("20261206000400");
  });

  it("is one bounded transaction (SA-582 wrap)", () => {
    expect((executable.match(/^BEGIN;/gm) ?? []).length).toBe(1);
    expect((executable.match(/^COMMIT;/gm) ?? []).length).toBe(1);
    expect((executable.match(/SET LOCAL lock_timeout = '5s'/g) ?? []).length).toBe(1);
    expect(executable.trim().startsWith("BEGIN;")).toBe(true);
    expect(executable.trim().endsWith("COMMIT;")).toBe(true);
  });

  it("creates the two enums with exactly the ruled values", () => {
    const flat = squash(tx1);
    expect(flat).toContain(
      `CREATE TYPE "CustomerRefundSourceKind" AS ENUM ('RETURN', 'ADVANCE', 'CREDIT_NOTE');`,
    );
    expect(flat).toContain(
      `CREATE TYPE "CustomerRefundStatus" AS ENUM ('REQUESTED', 'PAID', 'REJECTED', 'CANCELLED', 'VOID');`,
    );
    expect(Object.values(CustomerRefundSourceKind)).toEqual(["RETURN", "ADVANCE", "CREDIT_NOTE"]);
    expect(Object.values(CustomerRefundStatus)).toEqual([
      "REQUESTED",
      "PAID",
      "REJECTED",
      "CANCELLED",
      "VOID",
    ]);
  });

  it("adds each of the seven CHECKs, enforced from the first row (never NOT VALID)", () => {
    for (const name of CHECKS) {
      expect(squash(tx1)).toMatch(new RegExp(`ADD CONSTRAINT "${name}" CHECK \\(.*?\\)[,;]`));
    }
    expect((tx1.match(/\bCHECK\b/g) ?? []).length).toBe(CHECKS.length);
    expect(executable).not.toMatch(/NOT VALID|VALIDATE CONSTRAINT/);
  });

  it("the CHECKs say what the ruling says", () => {
    const flat = squash(tx1);
    // R-628: NaN is refused by its own named CHECK (the SA-816 form), never folded into "> 0"
    expect(flat).toContain(
      `ADD CONSTRAINT "CustomerRefund_amount_positive_chk" CHECK ("amount" > 0),`,
    );
    expect(flat).toContain(
      `ADD CONSTRAINT "CustomerRefund_amount_not_nan" CHECK ("amount" <> 'NaN'::numeric),`,
    );
    expect(flat).toContain(
      `CHECK ("tender" IS NULL OR "tender" NOT IN ('CREDIT_NOTE', 'ADVANCE'))`,
    );
    expect(flat).toContain(`CHECK ("tender" IS NOT NULL OR "sourceKind" = 'RETURN')`);
    expect(flat).toContain(`CHECK ("status" <> 'PAID' OR "refundedAt" IS NOT NULL)`);
    for (const [kind, own, others] of [
      ["RETURN", "returnId", ["advancePaymentId", "creditNoteId"]],
      ["ADVANCE", "advancePaymentId", ["returnId", "creditNoteId"]],
      ["CREDIT_NOTE", "creditNoteId", ["returnId", "advancePaymentId"]],
    ] as const) {
      expect(flat).toContain(
        `("sourceKind" = '${kind}' AND "${own}" IS NOT NULL AND "${others[0]}" IS NULL AND "${others[1]}" IS NULL)`,
      );
    }
  });

  it("has the ruled unique keys and indexes, and every FK is ON DELETE RESTRICT", () => {
    const flat = squash(tx1);
    for (const idx of [
      `UNIQUE INDEX "CustomerRefund_returnId_key" ON "CustomerRefund"("returnId")`,
      `UNIQUE INDEX "CustomerRefund_tenantId_idempotencyKey_key" ON "CustomerRefund"("tenantId", "idempotencyKey")`,
      `UNIQUE INDEX "CustomerRefund_tenantId_refundNumber_key" ON "CustomerRefund"("tenantId", "refundNumber")`,
      `INDEX "CustomerRefund_tenantId_refundedAt_idx" ON "CustomerRefund"("tenantId", "refundedAt")`,
      `INDEX "CustomerRefund_tenantId_registerKey_refundedAt_idx" ON "CustomerRefund"("tenantId", "registerKey", "refundedAt")`,
      `INDEX "CustomerRefund_tenantId_status_idx" ON "CustomerRefund"("tenantId", "status")`,
      `INDEX "CustomerRefund_customerId_idx" ON "CustomerRefund"("customerId")`,
      `INDEX "CustomerRefund_advancePaymentId_idx" ON "CustomerRefund"("advancePaymentId")`,
      `INDEX "CustomerRefund_creditNoteId_idx" ON "CustomerRefund"("creditNoteId")`,
      `INDEX "CustomerRefund_againstDayCloseId_idx" ON "CustomerRefund"("againstDayCloseId")`,
      `INDEX "CustomerRefund_invoiceId_idx" ON "CustomerRefund"("invoiceId")`,
      `INDEX "CustomerRefund_orderId_idx" ON "CustomerRefund"("orderId")`,
    ]) {
      expect(flat).toContain(idx);
    }
    const fks = [
      ...flat.matchAll(/FOREIGN KEY \("(\w+)"\) REFERENCES "(\w+)"\("id"\) ON DELETE (\w+)/g),
    ].map((m) => `${m[1]}>${m[2]}:${m[3]}`);
    expect(fks).toEqual([
      "tenantId>Tenant:RESTRICT",
      "customerId>Customer:RESTRICT",
      "returnId>Return:RESTRICT",
      "advancePaymentId>AdvancePayment:RESTRICT",
      "creditNoteId>CreditNote:RESTRICT",
      "invoiceId>Invoice:RESTRICT",
      "orderId>Order:RESTRICT",
    ]);
    // R-628: every FK column leads an index, so a RESTRICT check on a parent delete never scans this table
    const leading = new Set(
      [...flat.matchAll(/INDEX "\w+" ON "CustomerRefund"\("(\w+)"/g)].map((m) => m[1]),
    );
    expect(fks.map((fk) => fk.split(">")[0]).filter((col) => !leading.has(col))).toEqual([]);
  });

  it("is additive: no existing table or type is altered, nothing dropped or back-filled", () => {
    const altered = [...executable.matchAll(/ALTER TABLE "(\w+)"/g)].map((m) => m[1]);
    expect(new Set(altered)).toEqual(new Set(["CustomerRefund"]));
    expect(executable).not.toMatch(
      /\bDROP\b|\bTRUNCATE\b|^\s*(UPDATE|DELETE|INSERT)\b|ALTER COLUMN|\bRENAME\b|ALTER TYPE|ADD VALUE/im,
    );
  });
});
