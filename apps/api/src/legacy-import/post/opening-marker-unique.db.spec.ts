/**
 * REG-IF3B PR1 (panel 2026-12-03 if3b-post-opening-items, ruling 1a; owner box "DB sitting for IF-3b-PR1", option A), real
 * Postgres: the opening marker `legacyDocumentId` on Invoice and AdvancePayment is unique PER BUSINESS, and a marker can
 * never sit on a row with no business. A unique index treats NULLs as distinct, so that hole is closed by the validated
 * `*_tenantId_nn` CHECKs (T6, 20260920220100) the decision's own CHECK would have duplicated; this spec pins them.
 *
 * Raw SQL on purpose: the spec reads the migrated schema itself, so on a tree without PR 1's folders it fails on the
 * missing column (the decision's GUARD), and the constraint names it expects are the migration's own.
 *
 * Runs only under `npm run local:test:db` (jest.db.config.js; RUN_DB_SPECS set, DATABASE_URL at a local Postgres). Both
 * businesses are throwaway `qa-if3b-pr1-<run>-*` slugs approved by `assertTestTenant`; `afterAll` deletes what it created.
 */
import { randomUUID } from "crypto";
import { Client } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const MARKER = "QUICKBOOKS:untyped+:inv-1001";

describeDb("REG-IF3B PR1 opening marker unique (real Postgres)", () => {
  let db: Client;
  const tenants: string[] = [];
  const users: string[] = [];
  const customers: string[] = [];
  const invoices: string[] = [];
  const advances: string[] = [];

  /** A business with one customer; returns [tenantId, customerId]. */
  async function business(tag: string): Promise<[string, string]> {
    const slug = assertTestTenant(`qa-if3b-pr1-${RUN}-${tag}`, "opening-marker-unique.db.spec.ts");
    const t = `t-${RUN}-${tag}`;
    const u = `u-${RUN}-${tag}`;
    const c = `c-${RUN}-${tag}`;
    await db.query(
      `INSERT INTO "Tenant" (id, slug, name, "updatedAt") VALUES ($1, $2, $2, now())`,
      [t, slug],
    );
    tenants.push(t);
    await db.query(
      `INSERT INTO "User" (id, email, username, role, "tenantId", "updatedAt")
       VALUES ($1, $2, $1, 'CUSTOMER', $3, now())`,
      [u, `${u}@example.invalid`, t],
    );
    users.push(u);
    await db.query(
      `INSERT INTO "Customer" (id, "userId", "businessName", "contactName", "tenantId", "updatedAt")
       VALUES ($1, $2, 'Acme Foods', 'Acme', $3, now())`,
      [c, u, t],
    );
    customers.push(c);
    return [t, c];
  }

  let n = 0;
  async function invoice(tenantId: string | null, customerId: string, marker: string | null) {
    const id = `inv-${RUN}-${++n}`;
    await db.query(
      `INSERT INTO "Invoice" (id, "invoiceNumber", "customerId", "tenantId", subtotal, total, "updatedAt", "legacyDocumentId")
       VALUES ($1, $1, $2, $3, 10, 10, now(), $4)`,
      [id, customerId, tenantId, marker],
    );
    invoices.push(id);
  }
  async function advance(tenantId: string | null, customerId: string, marker: string | null) {
    const id = `adv-${RUN}-${++n}`;
    await db.query(
      `INSERT INTO "AdvancePayment" (id, "customerId", "tenantId", amount, balance, method, "updatedAt", "legacyDocumentId")
       VALUES ($1, $2, $3, 25, 25, 'CASH', now(), $4)`,
      [id, customerId, tenantId, marker],
    );
    advances.push(id);
  }
  const pgError = (code: string, constraint: string) =>
    expect.objectContaining({ code, constraint });

  beforeAll(async () => {
    db = new Client({ connectionString: requireLocalDatabaseUrl() });
    await db.connect();
  });

  afterAll(async () => {
    await db.query(`DELETE FROM "Invoice" WHERE id = ANY($1)`, [invoices]);
    await db.query(`DELETE FROM "AdvancePayment" WHERE id = ANY($1)`, [advances]);
    await db.query(`DELETE FROM "Customer" WHERE id = ANY($1)`, [customers]);
    await db.query(`DELETE FROM "User" WHERE id = ANY($1)`, [users]);
    await db.query(`DELETE FROM "Tenant" WHERE id = ANY($1)`, [tenants]);
    await db.end();
  });

  it("marker unique is per business: two businesses each post the marker; one business twice is refused", async () => {
    const [a, ca] = await business("a");
    const [b, cb] = await business("b");
    await invoice(a, ca, MARKER);
    await invoice(b, cb, MARKER);
    await expect(invoice(a, ca, MARKER)).rejects.toEqual(
      pgError("23505", "Invoice_tenantId_legacyDocumentId_key"),
    );
    await advance(a, ca, MARKER);
    await advance(b, cb, MARKER);
    await expect(advance(a, ca, MARKER)).rejects.toEqual(
      pgError("23505", "AdvancePayment_tenantId_legacyDocumentId_key"),
    );
  });

  it("unmarked rows never collide: many NULL markers in one business", async () => {
    const [a, ca] = await business("c");
    await invoice(a, ca, null);
    await invoice(a, ca, null);
    await advance(a, ca, null);
    await advance(a, ca, null);
  });

  it("a marked row with no business is refused (the tenantId CHECK closes the NULL-business hole)", async () => {
    const [, c] = await business("d");
    await expect(invoice(null, c, MARKER)).rejects.toEqual(pgError("23514", "Invoice_tenantId_nn"));
    await expect(advance(null, c, MARKER)).rejects.toEqual(
      pgError("23514", "AdvancePayment_tenantId_nn"),
    );
  });
});
