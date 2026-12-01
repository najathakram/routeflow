import { readFileSync, readdirSync } from "fs";
import { join } from "path";

import {
  MOVEMENT_TYPE_VALUES,
  PURCHASE_ORDER_CHARGE_BASIS_VALUES,
  PURCHASE_ORDER_CHARGE_POSTING_MODE_VALUES,
} from "@routeflow/types";

/**
 * W-1483 P2 (SA-1341 + Amendment 1, SA-1540 3.3 / 3.4): the landed-cost schema in THREE migration folders, with no app behaviour.
 *   A  the two enum values alone (an added enum value cannot be used in the transaction that adds it).
 *   B  "StockMovement"."costValue" + its CHECKs, "PurchaseOrderCharge"."postRequestedAt" / "postedAt", the posting-mode enum
 *      and the append-only "PurchaseOrderChargePosting" table. One transaction, lock_timeout 5s. The two StockMovement CHECKs are
 *      added NOT VALID and never validated here: every StockMovement statement in B is metadata only.
 *   C  the two VALIDATE CONSTRAINT statements and nothing else, in their own transaction (SHARE UPDATE EXCLUSIVE: stock writes continue
 *      during the scan; in one transaction with ADD COLUMN they could not, because ADD COLUMN holds ACCESS EXCLUSIVE to COMMIT).
 * Pins the SQL text, the CHECKs, the FK delete actions and the order of the lock-heavy StockMovement statements.
 */
const FOLDER_A = "20261129000100_landed_cost_enums";
const FOLDER_B = "20261129000200_landed_cost_posting";
const FOLDER_C = "20261129000300_landed_cost_validate";
const W1447_PR_A = "20261129000000_return_item_never_billed_qty"; // not on master yet; these folders must sort after it
const PREVIOUS_NEWEST = "20261126000200_invoice_item_system_kind_imported_summary"; // master's newest when these were cut
const MIGRATIONS_DIR = join(__dirname, "..", "..", "prisma", "migrations");

const load = (folder: string) => {
  const sql = readFileSync(join(MIGRATIONS_DIR, folder, "migration.sql"), "utf8");
  const executable = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  return { sql, executable, flat: executable.replace(/\s+/g, " ").trim() };
};
const A = load(FOLDER_A);
const B = load(FOLDER_B);
const C = load(FOLDER_C);

/** The executable statements of a folder, one string each, whitespace collapsed. */
const statements = (executable: string): string[] =>
  executable
    .split(";")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length > 0);

const table = (name: string): string => {
  const m = B.flat.match(
    new RegExp(`CREATE TABLE "${name}" \\((.*?)\\); (?:-- |CREATE|ALTER|COMMIT)`),
  );
  expect(m).not.toBeNull();
  return m![1];
};
const fk = (from: string, col: string, to: string, action: string): string =>
  `ALTER TABLE "${from}" ADD CONSTRAINT "${from}_${col}_fkey" FOREIGN KEY ("${col}") REFERENCES "${to}"("id") ON DELETE ${action} ON UPDATE CASCADE`;
const enumValues = (name: string): string[] => {
  const m = B.flat.match(new RegExp(`CREATE TYPE "${name}" AS ENUM \\(([^)]*)\\)`));
  expect(m).not.toBeNull();
  return m![1].split(",").map((v) => v.trim().replace(/'/g, ""));
};
/** The statement text of one StockMovement ALTER that carries `needle`. */
const stockMovementAlter = (needle: string): string => {
  const s = statements(B.executable).find(
    (st) => st.startsWith('ALTER TABLE "StockMovement"') && st.includes(needle),
  );
  expect(s).toBeDefined();
  return s!;
};

const POSTING_NUMERIC_COLUMNS = [
  "allocated",
  "toStock",
  "toOpenOrders",
  "toCogs",
  "received",
  "inStock",
  "openOrderPieces",
  "alreadyInvoiced",
];

describe("W-1483 P2 migration folders (landed-cost schema)", () => {
  it("all three sort after the previous newest migration and W-1447 PR-A, A < B < C, each owning its timestamp", () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((n) => n !== "migration_lock.toml");
    expect(FOLDER_A > PREVIOUS_NEWEST).toBe(true);
    expect(FOLDER_A > W1447_PR_A).toBe(true);
    expect(FOLDER_B > FOLDER_A).toBe(true);
    expect(FOLDER_C > FOLDER_B).toBe(true);
    expect(all.filter((n) => n.startsWith("20261129000100"))).toEqual([FOLDER_A]);
    expect(all.filter((n) => n.startsWith("20261129000200"))).toEqual([FOLDER_B]);
    expect(all.filter((n) => n.startsWith("20261129000300"))).toEqual([FOLDER_C]);
  });

  describe("folder A: the two enum values, alone", () => {
    it("holds BEGIN, the 5s lock timeout, the two ADD VALUE statements and COMMIT, and nothing else", () => {
      expect(statements(A.executable)).toEqual([
        "BEGIN",
        "SET LOCAL lock_timeout = '5s'",
        `ALTER TYPE "MovementType" ADD VALUE 'LANDED_COST'`,
        `ALTER TYPE "PurchaseOrderChargeBasis" ADD VALUE 'MANUAL'`,
        "COMMIT",
      ]);
    });
  });

  describe("folder B: one bounded transaction", () => {
    it("is one transaction with the 5s lock timeout, and adds no enum value (A owns them)", () => {
      expect((B.executable.match(/^BEGIN;/gm) ?? []).length).toBe(1);
      expect((B.executable.match(/^COMMIT;/gm) ?? []).length).toBe(1);
      expect(B.executable).toContain("SET LOCAL lock_timeout = '5s'");
      expect(B.executable).not.toMatch(/ADD VALUE/);
      expect(B.executable).not.toMatch(/CONCURRENTLY/);
    });

    it("has a LOCK PROFILE header, and C has one too", () => {
      expect(B.sql).toMatch(/^-- LOCK PROFILE:/m);
      expect(C.sql).toMatch(/^-- LOCK PROFILE:/m);
    });

    it("contains no VALIDATE: B holds every DDL statement and each StockMovement one is metadata only", () => {
      expect(B.executable).not.toMatch(/VALIDATE/);
    });

    it("creates the posting-mode enum with exactly the ruled values, matching the shared mirror", () => {
      expect(enumValues("PurchaseOrderChargePostingMode")).toEqual([
        "CAPITALISED",
        "EXPENSED_STANDARD",
        "EXPENSED_NO_STOCK",
        "EXPENSED_LEDGER_GAP",
      ]);
      expect([...PURCHASE_ORDER_CHARGE_POSTING_MODE_VALUES]).toEqual(
        enumValues("PurchaseOrderChargePostingMode"),
      );
    });

    it("the shared mirrors carry the two values folder A adds", () => {
      expect(MOVEMENT_TYPE_VALUES).toContain("LANDED_COST");
      expect(PURCHASE_ORDER_CHARGE_BASIS_VALUES).toContain("MANUAL");
    });
  });

  describe("StockMovement.costValue", () => {
    it("is one nullable DECIMAL(12,2) column: no default, no backfill, no rewrite", () => {
      const add = stockMovementAlter("ADD COLUMN");
      expect(add).toBe('ALTER TABLE "StockMovement" ADD COLUMN "costValue" DECIMAL(12,2)');
      expect(B.executable).not.toMatch(/^\s*UPDATE\b/im);
      expect(B.executable).not.toMatch(/\bALTER COLUMN\b|\bDROP\b|\bTRUNCATE\b|\bRENAME\b/);
    });

    it("carries the iff-landed CHECK and the NaN guard, each added NOT VALID in B and VALIDATEd in C", () => {
      expect(B.flat).toContain(
        `ADD CONSTRAINT "StockMovement_costValue_iff_landed" CHECK ((("type" = 'LANDED_COST') = ("costValue" IS NOT NULL))) NOT VALID`,
      );
      expect(B.flat).toContain(
        `ADD CONSTRAINT "StockMovement_costValue_not_nan" CHECK ("costValue" <> 'NaN'::numeric) NOT VALID`,
      );
      for (const name of [
        "StockMovement_costValue_iff_landed",
        "StockMovement_costValue_not_nan",
      ]) {
        const added = B.executable.indexOf(`ADD CONSTRAINT "${name}"`);
        expect(added).toBeGreaterThan(-1);
        expect(C.flat).toContain(`ALTER TABLE "StockMovement" VALIDATE CONSTRAINT "${name}"`);
      }
    });

    it("runs every StockMovement statement LAST: each is metadata only, but its lock is held to COMMIT, so the other locks wait first", () => {
      const stmts = statements(B.executable);
      const firstSm = stmts.findIndex((s) => s.startsWith('ALTER TABLE "StockMovement"'));
      expect(firstSm).toBeGreaterThan(-1);
      // everything after the first StockMovement lock is StockMovement work, a posting FK to it, or the COMMIT
      for (const st of stmts.slice(firstSm)) {
        const ok =
          st === "COMMIT" ||
          st.startsWith('ALTER TABLE "StockMovement"') ||
          (st.includes('REFERENCES "StockMovement"') && !st.includes("CREATE"));
        expect(ok).toBe(true);
      }
      // and the other tables' work (creates, indexes, the other foreign keys) is all before it
      stmts.forEach((st, i) => {
        if (i < firstSm) expect(st).not.toMatch(/REFERENCES "StockMovement"/);
      });
    });
  });

  describe("folder C: the two VALIDATE statements, alone", () => {
    it("holds BEGIN, the 5s lock timeout, the two VALIDATE CONSTRAINT statements and COMMIT, and nothing else", () => {
      expect(statements(C.executable)).toEqual([
        "BEGIN",
        "SET LOCAL lock_timeout = '5s'",
        'ALTER TABLE "StockMovement" VALIDATE CONSTRAINT "StockMovement_costValue_iff_landed"',
        'ALTER TABLE "StockMovement" VALIDATE CONSTRAINT "StockMovement_costValue_not_nan"',
        "COMMIT",
      ]);
    });
  });

  describe("PurchaseOrderCharge.postRequestedAt / postedAt", () => {
    it("adds two nullable TIMESTAMP(3) columns and the posted-after-requested CHECK", () => {
      expect(B.flat).toContain(
        'ALTER TABLE "PurchaseOrderCharge" ADD COLUMN "postRequestedAt" TIMESTAMP(3), ADD COLUMN "postedAt" TIMESTAMP(3)',
      );
      expect(B.flat).toContain(
        `ADD CONSTRAINT "PurchaseOrderCharge_posted_after_requested" CHECK ("postedAt" IS NULL OR "postRequestedAt" IS NOT NULL)`,
      );
    });
  });

  describe("PurchaseOrderChargePosting (append-only)", () => {
    it("has tenantId NOT NULL, money at DECIMAL(12,2), quantities at DECIMAL(10,3) and the nullable links", () => {
      const body = table("PurchaseOrderChargePosting");
      expect(body).toContain('"id" TEXT NOT NULL');
      expect(body).toContain('"tenantId" TEXT NOT NULL');
      expect(body).toContain('"chargeAllocationId" TEXT NOT NULL');
      expect(body).toContain('"productId" TEXT NOT NULL');
      for (const c of ["allocated", "toStock", "toOpenOrders", "toCogs"]) {
        expect(body).toContain(`"${c}" DECIMAL(12,2) NOT NULL`);
      }
      for (const c of ["received", "inStock", "openOrderPieces", "alreadyInvoiced"]) {
        expect(body).toContain(`"${c}" DECIMAL(10,3) NOT NULL`);
      }
      expect(body).toContain('"mode" "PurchaseOrderChargePostingMode" NOT NULL');
      expect(body).toMatch(/"stockMovementId" TEXT,/);
      expect(body).toMatch(/"reversesPostingId" TEXT,/);
      expect(body).toContain('"effectiveAt" TIMESTAMP(3) NOT NULL,');
      expect(body).toMatch(/"createdById" TEXT,/);
      expect(body).toContain('"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP');
      expect(body).not.toMatch(/updatedAt|voidedAt/);
    });

    it("carries the three invariant CHECKs with their exact text", () => {
      expect(B.flat).toContain(
        `CONSTRAINT "PurchaseOrderChargePosting_parts_sum_allocated" CHECK ("toStock" + "toOpenOrders" + "toCogs" = "allocated")`,
      );
      expect(B.flat).toContain(
        `CONSTRAINT "PurchaseOrderChargePosting_not_self" CHECK ("reversesPostingId" <> "id")`,
      );
      expect(B.flat).toContain(
        `CONSTRAINT "PurchaseOrderChargePosting_expensed_no_stock" CHECK ("toStock" = 0 OR "mode" = 'CAPITALISED')`,
      );
    });

    it("guards every NUMERIC column against NaN (SA-816 (d)1), one CHECK each", () => {
      for (const col of POSTING_NUMERIC_COLUMNS) {
        expect(B.flat).toContain(
          `CONSTRAINT "PurchaseOrderChargePosting_${col}_not_nan" CHECK ("${col}" <> 'NaN'::numeric)`,
        );
      }
    });

    it("adds the unique reversal index and the five lookup indexes", () => {
      expect(B.flat).toContain(
        'CREATE UNIQUE INDEX "PurchaseOrderChargePosting_reversesPostingId_key" ON "PurchaseOrderChargePosting"("reversesPostingId")',
      );
      expect(B.flat).toContain(
        'CREATE INDEX "PurchaseOrderChargePosting_tenantId_effectiveAt_idx" ON "PurchaseOrderChargePosting"("tenantId", "effectiveAt")',
      );
      for (const col of ["chargeAllocationId", "productId", "stockMovementId", "createdById"]) {
        expect(B.flat).toContain(
          `CREATE INDEX "PurchaseOrderChargePosting_${col}_idx" ON "PurchaseOrderChargePosting"("${col}")`,
        );
      }
    });

    it("allows one forward posting per allocation: a partial unique index that leaves reversal rows out (SA-1348)", () => {
      expect(B.flat).toContain(
        'CREATE UNIQUE INDEX "PurchaseOrderChargePosting_chargeAllocationId_live_key" ON "PurchaseOrderChargePosting"("chargeAllocationId") WHERE "reversesPostingId" IS NULL;',
      );
    });

    it("adds the foreign keys with the ruled delete actions: a posted allocation can never be deleted (RESTRICT)", () => {
      const T = "PurchaseOrderChargePosting";
      expect(B.flat).toContain(fk(T, "tenantId", "Tenant", "RESTRICT"));
      expect(B.flat).toContain(
        fk(T, "chargeAllocationId", "PurchaseOrderChargeAllocation", "RESTRICT"),
      );
      expect(B.flat).toContain(fk(T, "productId", "Product", "RESTRICT"));
      expect(B.flat).toContain(fk(T, "stockMovementId", "StockMovement", "RESTRICT"));
      expect(B.flat).toContain(fk(T, "reversesPostingId", T, "RESTRICT"));
      expect(B.flat).toContain(fk(T, "createdById", "User", "SET NULL"));
      expect(B.flat).not.toMatch(
        /"PurchaseOrderChargePosting_[A-Za-z]+_fkey"[^;]*ON DELETE CASCADE/,
      );
    });
  });

  it("touches no existing table except the one StockMovement column, the two PurchaseOrderCharge columns and FKs from the new table", () => {
    expect(B.executable).not.toMatch(/\bDROP\b|\bTRUNCATE\b|^\s*(DELETE|INSERT)\b|\bRENAME\b/im);
    const altered = [...B.executable.matchAll(/ALTER TABLE "([A-Za-z]+)"/g)].map((m) => m[1]);
    for (const t of altered) {
      expect(t).toMatch(/^(StockMovement|PurchaseOrderCharge|PurchaseOrderChargePosting)$/);
    }
  });
});
