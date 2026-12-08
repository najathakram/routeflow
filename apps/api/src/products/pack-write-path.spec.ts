import * as fs from "fs";
import * as path from "path";
import { PACK_WRITE_PATH_COMPLETE } from "@routeflow/pricing";

/**
 * SA-795 (h), structural pin. Tier rules above 0% and order-unit switches are OFF until every writer of the pack price
 * columns (`Product.pricePerUnit`, `priceTier2-5`, `packAuto`) goes through the one write path (materializePack).
 *
 *   1. A NEW writer outside the write path fails here: use the write path, or add the file to OUTSIDE_WRITERS on purpose.
 *   2. A listed file that no longer writes fails here too, so the list only shrinks as writers move to the write path.
 *   3. `PACK_WRITE_PATH_COMPLETE` may be `true` ONLY when OUTSIDE_WRITERS is empty. NON_PRODUCTION may stay non-empty
 *      under the three W-930 Lens (a) pins below. The flip PR goes to the owner: it turns on tier discounts and
 *      order-unit switches for every business.
 *
 * The scan is a text tripwire, not a proof: a non-spec file counts as a writer when it names a column as an object key
 * with a value (not a select flag, type member, orderBy direction or where operator), as a shorthand key or as an
 * assignment target, or builds its data with `pickPriceColumns(...)` (computed keys), AND it makes a DB write call, or when
 * it has a raw `UPDATE ... SET` on a column. A `false`/`null` value counts as a write (only `true` is a select flag).
 */

/** Files that ARE the write path (empty until S9 lands it). */
const WRITE_PATH_FILES: readonly string[] = [
  // S9 (K1): the price save/undo write path; it takes the product lock, then the pack columns through `materializePack`.
  "apps/api/src/products/price-state.ts",
  "apps/api/src/products/product-price-write.service.ts",
  // W-930 slice 6: re-materializes the pack columns from the ladder after a unit edit, under the product lock.
  "apps/api/src/products/pack-rematerialize.ts",
];

/**
 * Today's PRODUCTION writers outside the write path (W-930 slice 5 classification). Only ever shrinks: slice 6 moves each
 * onto `materializePack`, one cluster per PR, each with its own SA lite ruling.
 */
const OUTSIDE_WRITERS: readonly string[] = [
  "apps/api/src/import/migration.service.ts", // the migration import creates and updates products with their prices
  "apps/api/src/import/variant-resolution.service.ts", // import creates variant products with prices
  "apps/api/src/inventory/inventory.service.ts", // variant create from the inventory screens
  "apps/api/src/products/family-price.ts", // propagateFamilyPrice updateMany writes all five columns through pickPriceColumns (computed keys)
  "apps/api/src/products/product-families.service.ts", // family create and edit
  "apps/api/src/products/products.service.ts", // product create, update, bulk edits and the Zoho import
];

/**
 * Seeds, scripts and DB-spec fixtures that write the columns directly and never run in a production request (W-930
 * slice 5). Listed apart so the production list above is the real slice-6 backlog. Only ever shrinks, is path-restricted,
 * and every entry that can write prod rows says how (W-930 Lens (a), pinned below).
 */
const NON_PRODUCTION: readonly string[] = [
  "apps/api/prisma/seed.ts", // the `test` tenant seed; remote only with SEED_ALLOW_REMOTE=1; prod rows: packAuto 0, typed prices
  "apps/api/scripts/demo-seed.js", // builds the routeflow-demo sales-demo tenant; prod rows: packAuto 0, typed prices
  "apps/api/scripts/e2e-seed.js", // the Playwright E2E seed; prod rows: packAuto 0, typed prices
  "apps/api/scripts/qa-multi-seller.js", // QA multi-seller scenarios on qa-* tenants; prod rows: packAuto 0, typed prices
  "apps/api/scripts/reset-and-seed.ts", // local-dev reset and seed; local DB only (productionGuard)
  "apps/api/scripts/reset-seed.js", // local-dev reset and seed; local DB only (productionGuard)
  "apps/api/scripts/sales-facts-timing.ts", // a timing script that seeds one tenant with volume data; local DB only (requireLocalDatabaseUrl)
  "apps/api/scripts/seed-marketing-screenshot-products.js", // screenshot products on the `test` tenant; prod rows: packAuto 0, typed prices
  "apps/api/scripts/seed-test-catalog.js", // a dummy catalog on the `test` tenant; prod rows: packAuto 0, typed prices
  "apps/api/src/inventory/testing/count-db-harness.ts", // a count DB-spec fixture, never production
  "apps/api/src/inventory/testing/order-stock-world.ts", // a test fixture that seeds stock worlds, never production
  "apps/api/src/inventory/testing/sa802-world.ts", // SA-802 / SA-828 DB-spec fixture (qa-sa802-* tenants), never production
  "apps/api/src/invoices/testing/issued-edit-db-harness.ts", // IF-2a DB-spec fixture that seeds priced products (qa-* tenants), never production
  "apps/api/src/orders/testing/units-fold-db-harness.ts", // a test fixture that seeds units-fold tenants (qa-ufold-*), never production
];

/**
 * W-930 Lens (a): NON_PRODUCTION only ever shrinks. Lower this with the list; never raise it. A new seed or fixture that
 * writes the columns goes through the write path instead.
 */
const NON_PRODUCTION_CEILING = 14;

/** Where a NON_PRODUCTION file may live: scripts, prisma, or a testing/ folder. A src non-testing file is production. */
const NON_PRODUCTION_PATH = (f: string): boolean =>
  f.startsWith("apps/api/scripts/") || f.startsWith("apps/api/prisma/") || f.includes("/testing/");

/**
 * W-930 Lens (a) 3: a NON_PRODUCTION script that can write PRODUCTION rows (demo-seed.js, anything run via `railway run`
 * or the Railway proxy, and prisma/seed.ts under SEED_ALLOW_REMOTE) either goes through the write path or writes packAuto 0 with typed prices. Its one-line why above
 * says which ("prod rows: ..."). Today every one leaves packAuto at its default 0 and types all five prices.
 */
const PROD_ROWS_WRITE_PATH = "prod rows: write path";
const PROD_ROWS_TYPED = "prod rows: packAuto 0, typed prices";
const REACHES_PROD = /railway run|RAILWAY_TCP_PROXY/;
const ALWAYS_PROD = ["apps/api/scripts/demo-seed.js", "apps/api/prisma/seed.ts"];

/**
 * W-930 slice 6 (plan-w1504 Lens (b)): files that write ProductUnit level prices and END each such write with
 * `rematerializePack` (pack-rematerialize.ts), their only path to the Product pack columns. The scan still finds their
 * ProductUnit writes; they are on the write path through the re-materialize, pinned below.
 */
const ROUTED_UNIT_WRITERS: readonly string[] = [
  "apps/api/src/products/product-units.service.ts", // create, update and remove each end with rematerializePack
];
/** A write to the Product model itself (not ProductUnit): a routed file must have none. */
const PRODUCT_MODEL_WRITE =
  /\.products?\s*\.\s*(?:create|createMany|update|updateMany|upsert)\s*\(|\bproducts?\s*:\s*\{\s*(?:create|createMany|update|updateMany|upsert|connectOrCreate)\b|INSERT\s+INTO\s+"?Product"?[\s(]|UPDATE\s+"?Product"?\s/;

/** Every listed writer outside the write path, production or not. */
const LISTED: readonly string[] = [...OUTSIDE_WRITERS, ...NON_PRODUCTION];

const REPO = path.resolve(__dirname, "../../../..");
const ROOTS = ["apps/api/src", "apps/api/scripts", "apps/api/prisma"];
const KEY = "(?:pricePerUnit|priceTier[2-5]|packAuto)";

let nested = "[^{}]*";
for (let i = 0; i < 4; i++) nested = `(?:[^{}]|\\{${nested}\\})*`;
const DATA_BLOCK = new RegExp(
  `\\b(?:data|create|update|set)\\s*:\\s*\\{${nested}?\\b${KEY}\\b`,
  "s",
);
const ASSIGN = new RegExp(`(?:\\.|\\[\\s*["'])${KEY}["']?\\s*\\]?\\s*[-+*]?=(?!=)`);
const RAW_SQL = new RegExp(`\\bSET\\b[^;\`]{0,400}"?${KEY}"?\\s*=`, "i");
// `pricePerUnit: <value>` that is not a select flag, a type member, an orderBy direction or a where operator.
const KEY_VALUE = new RegExp(
  // The exclusion sits right after the colon and owns the whitespace: a trailing `\s*` outside it backtracks to
  // zero spaces, the lookahead then sees the space, and `pricePerUnit: true` was never excluded.
  `\\b${KEY}\\s*:(?!\\s*(?:true\\b|["'](?:asc|desc)["']|\\{|(?:number|string|boolean|unknown|any|Numeric|Decimal|Prisma\\.Decimal)\\b))`,
);
const SHORTHAND = new RegExp(`[{,]\\s*${KEY}\\s*[,}]`);
// A data object built by `pickPriceColumns(...)` (family-price.ts) carries all five columns under computed keys, so no column
// name appears next to the write. Naming the picker in a file that also writes counts as a writer.
const COMPUTED = /\bpickPriceColumns\s*\(/;
// W-930 slice 5: the write must be a Product or ProductUnit write (a delegate call, a nested write through a parent, or
// raw SQL into either table). ProductUnit stays in until the SA rules whether level prices are in this pin's scope.
// Another model's write (`invoiceItem.updateMany`) or a raw row lock (`SELECT ... FOR UPDATE`) beside an in-memory price
// key is not a pack writer. A raw `SET <column> =` still counts on its own (RAW_SQL).
const DB_WRITE =
  /\.(?:products?|productUnits?)\s*\.\s*(?:create|createMany|update|updateMany|upsert)(?:AndReturn)?\s*\(|\b(?:products?|productUnits?|units)\s*:\s*\{\s*(?:create|createMany|update|updateMany|upsert|connectOrCreate)\b|INSERT\s+INTO\s+"?Product(?:Unit)?"?[\s(]|UPDATE\s+"?Product(?:Unit)?"?\s/;

const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

function writesPackColumns(src: string): boolean {
  const code = stripComments(src);
  if (RAW_SQL.test(code)) return true;
  const keyed =
    DATA_BLOCK.test(code) ||
    ASSIGN.test(code) ||
    KEY_VALUE.test(code) ||
    SHORTHAND.test(code) ||
    COMPUTED.test(code);
  return keyed && DB_WRITE.test(code);
}

function walk(dir: string, out: string[]): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "dist") walk(p, out);
    } else if (/\.(ts|js|mjs|cjs)$/.test(e.name) && !/\.(spec|test)\./.test(e.name)) {
      out.push(p);
    }
  }
}

function scan(): string[] {
  const files: string[] = [];
  for (const r of ROOTS) walk(path.join(REPO, r), files);
  return files
    .map((f) => path.relative(REPO, f).split(path.sep).join("/"))
    .filter((rel) => writesPackColumns(fs.readFileSync(path.join(REPO, rel), "utf8")))
    .sort();
}

// ─── F1 (SA-796 R-4): who may call the engine's switch and materialize functions ─────────────────

/** Files outside packages/pricing that may name `materializePack` or `planOrderUnitSwitch`: the S9 write path. */
const USE_ALLOW: readonly string[] = [
  // S9 (K1): the write path itself; it names assertOrderUnitSwitchAllowed before any order-unit change.
  "apps/api/src/products/product-price-write.service.ts",
  // W-930 slice 6: the transaction-level re-materialize a unit edit ends with (ProductUnitsService).
  "apps/api/src/products/pack-rematerialize.ts",
];
const USE_ROOTS = [
  "apps/api/src",
  "apps/api/scripts",
  "apps/web/app",
  "apps/web/components",
  "apps/web/lib",
  "apps/mobile/app",
  "apps/mobile/components",
  "apps/mobile/lib",
  "apps/api/prisma",
  // every other package (pricing itself is the engine and is not scanned)
  ...fs
    .readdirSync(path.join(REPO, "packages"), { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== "pricing")
    .map((e) => `packages/${e.name}`),
];
const USE_NAMES = /\b(?:materializePack|planOrderUnitSwitch)\b/;
const GUARD_NAMES = /\b(?:assertOrderUnitSwitchAllowed|PACK_WRITE_PATH_COMPLETE)\b/;
const PASSES_FLAG = /\bwritePathComplete\b/;

function walkSources(dir: string, out: string[]): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!["node_modules", "dist", ".next", ".expo"].includes(e.name)) walkSources(p, out);
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name) && !/\.(spec|test)\./.test(e.name)) {
      out.push(p);
    }
  }
}

describe("SA-796 R-4 (F1): the engine's switch and materialize functions have no caller outside the write path", () => {
  const files: string[] = [];
  for (const r of USE_ROOTS) {
    if (fs.existsSync(path.join(REPO, r))) walkSources(path.join(REPO, r), files);
  }
  const rel = files.map((f) => path.relative(REPO, f).split(path.sep).join("/"));
  const code = (f: string) => stripComments(fs.readFileSync(path.join(REPO, f), "utf8"));
  const users = rel.filter((f) => USE_NAMES.test(code(f)));

  it("scans a real set of files, and the detectors are not vacuous", () => {
    expect(rel).toEqual(expect.arrayContaining(["apps/api/src/products/products.service.ts"]));
    expect(USE_NAMES.test("planOrderUnitSwitch(view, scope, to)")).toBe(true);
    expect(USE_NAMES.test("const x = materializePack(view);")).toBe(true);
    expect(USE_NAMES.test(stripComments("// materializePack"))).toBe(false);
    expect(PASSES_FLAG.test("materializePack(v, r, { writePathComplete: true })")).toBe(true);
  });

  it("a non-spec file that names them must be listed in USE_ALLOW", () => {
    expect(users.filter((f) => !USE_ALLOW.includes(f))).toEqual([]);
  });

  it("a listed file must also name the guard (assertOrderUnitSwitchAllowed or PACK_WRITE_PATH_COMPLETE)", () => {
    expect(USE_ALLOW.filter((f) => !GUARD_NAMES.test(code(f)))).toEqual([]);
  });

  it("no non-spec file passes writePathComplete (only specs may open the gate)", () => {
    expect(rel.filter((f) => PASSES_FLAG.test(code(f)))).toEqual([]);
  });
});

describe("SA-795 (h): writers of the pack price columns", () => {
  const found = scan();
  const outside = found.filter(
    (f) => !WRITE_PATH_FILES.includes(f) && !ROUTED_UNIT_WRITERS.includes(f),
  );

  it("no writer outside the write path other than the listed ones", () => {
    expect(outside.filter((f) => !LISTED.includes(f))).toEqual([]);
  });

  it("W-930 slice 6: a routed unit writer re-materializes and never writes the Product row itself", () => {
    const src = (f: string) => stripComments(fs.readFileSync(path.join(REPO, f), "utf8"));
    expect(ROUTED_UNIT_WRITERS.filter((f) => !found.includes(f))).toEqual([]); // still a unit-price writer
    // R-1315: create, update and remove each call the one `rematerialize` helper, which alone calls rematerializePack
    // with the subject `loadPack` built and the mode (priceAuthority decides there).
    const routedCalls = (f: string) => (src(f).match(/\bthis\.rematerialize\s*\(/g) ?? []).length;
    const directCalls = (f: string) => (src(f).match(/\brematerializePack\s*\(/g) ?? []).length;
    expect(ROUTED_UNIT_WRITERS.filter((f) => routedCalls(f) < 3 || directCalls(f) !== 1)).toEqual(
      [],
    );
    expect(
      ROUTED_UNIT_WRITERS.filter(
        (f) =>
          !/rematerializePack\(\s*tx,\s*productId,\s*\{\s*subject:\s*pack\.governed,/.test(src(f)),
      ),
    ).toEqual([]);
    expect(ROUTED_UNIT_WRITERS.filter((f) => PRODUCT_MODEL_WRITE.test(src(f)))).toEqual([]);
    expect(PRODUCT_MODEL_WRITE.test("tx.product.update({ where, data })")).toBe(true);
    expect(PRODUCT_MODEL_WRITE.test("tx.productUnit.update({ where, data })")).toBe(false);
  });

  it("every listed writer still writes (the lists only shrink)", () => {
    expect(LISTED.filter((f) => !outside.includes(f))).toEqual([]);
  });

  it("the classification holds: production writers live under src (no testing/), the rest are seeds, scripts or fixtures", () => {
    expect(OUTSIDE_WRITERS.filter((f) => NON_PRODUCTION.includes(f))).toEqual([]);
    expect(
      OUTSIDE_WRITERS.filter((f) => !f.startsWith("apps/api/src/") || f.includes("/testing/")),
    ).toEqual([]);
    expect(NON_PRODUCTION.filter((f) => !NON_PRODUCTION_PATH(f))).toEqual([]);
  });

  it("W-930 Lens (a) 1: NON_PRODUCTION is path-restricted (a src non-testing file is refused)", () => {
    expect(NON_PRODUCTION_PATH("apps/api/src/invoices/invoices.service.ts")).toBe(false);
    expect(NON_PRODUCTION_PATH("apps/api/src/inventory/testing/x.ts")).toBe(true);
    expect(NON_PRODUCTION_PATH("apps/api/scripts/x.js")).toBe(true);
    expect(NON_PRODUCTION_PATH("apps/api/prisma/seed.ts")).toBe(true);
  });

  it("W-930 Lens (a) 2: NON_PRODUCTION only shrinks (ceiling)", () => {
    expect(NON_PRODUCTION.length).toBeLessThanOrEqual(NON_PRODUCTION_CEILING);
  });

  it("W-930 Lens (a) 3: a script that can write prod rows says how, and packAuto-0 claims hold", () => {
    const self = fs.readFileSync(__filename, "utf8");
    const whyOf = (f: string) => self.split("\n").find((l) => l.includes(`"${f}", //`)) ?? "";
    const reaches = NON_PRODUCTION.filter(
      (f) =>
        ALWAYS_PROD.includes(f) || REACHES_PROD.test(fs.readFileSync(path.join(REPO, f), "utf8")),
    );
    expect(reaches).toEqual(expect.arrayContaining(ALWAYS_PROD));
    expect(
      reaches.filter(
        (f) => !whyOf(f).includes(PROD_ROWS_TYPED) && !whyOf(f).includes(PROD_ROWS_WRITE_PATH),
      ),
    ).toEqual([]);
    // A "packAuto 0" claim is checked: the file never writes a packAuto other than a literal 0.
    const nonZeroPackAuto = /\bpackAuto\s*:\s*(?!0\b)|\bpackAuto\s*[,}]/;
    expect(
      reaches.filter(
        (f) =>
          whyOf(f).includes(PROD_ROWS_TYPED) &&
          nonZeroPackAuto.test(fs.readFileSync(path.join(REPO, f), "utf8")),
      ),
    ).toEqual([]);
    // Only scripts that can reach prod carry a prod-rows why.
    expect(
      NON_PRODUCTION.filter((f) => !reaches.includes(f) && /prod rows:/.test(whyOf(f))),
    ).toEqual([]);
  });

  it("the constant is true only when no production writer is left", () => {
    expect(PACK_WRITE_PATH_COMPLETE && OUTSIDE_WRITERS.length > 0).toBe(false);
    // Not flipped here: the flip PR goes to the owner once OUTSIDE_WRITERS is empty (W-930 Lens (a)).
    expect(PACK_WRITE_PATH_COMPLETE).toBe(false);
  });

  it("a select flag is not a writer, a real pack-price write is (the KEY_VALUE exclusion bites)", () => {
    const select =
      "x.product.findMany({ select: { pricePerUnit: true, priceTier2: true } }); db.product.update(a);";
    const write = "db.product.update({ where: { id }, data: { pricePerUnit: 5 } });";
    expect(writesPackColumns(select)).toBe(false);
    expect(writesPackColumns(write)).toBe(true);
    expect(KEY_VALUE.test("pricePerUnit: true")).toBe(false);
    expect(KEY_VALUE.test("pricePerUnit:true")).toBe(false);
    expect(KEY_VALUE.test("pricePerUnit: price")).toBe(true);
  });

  describe("the detector (W-930 slice 1)", () => {
    const UPDATE = "await db.product.update({ where: { id } });";
    it("a select flag, a type member and an orderBy direction do not trip", () => {
      for (const src of [
        `${UPDATE} const r = await db.product.findMany({ select: { pricePerUnit: true, priceTier2: true } });`,
        `${UPDATE} const r = await db.product.findFirst({ select: { packAuto: true } });`,
        `${UPDATE} type Row = { pricePerUnit: Prisma.Decimal; priceTier3: number };`,
        `${UPDATE} const r = await db.product.findMany({ orderBy: { pricePerUnit: "asc" } });`,
        `${UPDATE} const where = { pricePerUnit: { gt: 0 } };`,
      ]) {
        expect(writesPackColumns(src)).toBe(false);
      }
    });
    it("a planted real write still trips, in every shape the scan was written for", () => {
      for (const src of [
        "await db.product.createMany({ data: rows.map((p) => ({ name: p.n, pricePerUnit: p.price })) });",
        "await db.product.update({ where: { id }, data: { pricePerUnit: x } });",
        "const d = { priceTier2: v }; await db.product.update({ where: { id }, data: d });",
        "const d = { pricePerUnit, name }; await db.product.update({ where: { id }, data: d });",
        "p.packAuto = true; await db.product.update({ where: { id }, data: p });",
        'await db.$executeRaw`UPDATE "Product" SET "priceTier4" = ${v} WHERE id = ${id}`;',
      ]) {
        expect(writesPackColumns(src)).toBe(true);
      }
    });
    it("a write through a variable holding false or null counts (the exclusion is for select flags, not values)", () => {
      for (const src of [
        "const d = { packAuto: false }; await db.product.update({ where: { id }, data: d });",
        "const d = { priceTier2: null }; await db.product.updateMany({ where: { id }, data: d });",
      ]) {
        expect(writesPackColumns(src)).toBe(true);
      }
    });
    it("a write whose keys are computed by pickPriceColumns counts (no column name appears in the file)", () => {
      expect(
        writesPackColumns(
          "const data = pickPriceColumns(family); await tx.product.updateMany({ where: { id }, data });",
        ),
      ).toBe(true);
      expect(writesPackColumns("const row = pickPriceColumns(family); return row;")).toBe(false);
    });
    it("a key that is only read or typed, with no write call in the file, is never a writer", () => {
      expect(writesPackColumns("const x = { pricePerUnit: 5 };")).toBe(false);
    });
  });

  describe("W-930 slice 5: only a Product write counts as the write", () => {
    it("an in-memory price key beside another model's write is not a pack writer", () => {
      for (const src of [
        // invoice-display-unit.ts: a ladder view built in memory, and the file writes InvoiceItem rows
        "const u = { id, priceTier2: str(row.priceTier2) }; await tx.invoiceItem.updateMany({ where, data: { unitLabel } });",
        // invoice-restriction-lines.ts: an in-memory ladder, and a raw row lock that writes nothing
        'const l = { product: { unit, pricePerUnit: 0 } }; await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${id} FOR UPDATE`;',
      ]) {
        expect(writesPackColumns(src)).toBe(false);
      }
    });
    it("a nested product create or update through a parent model still counts", () => {
      for (const src of [
        "await db.orderItem.create({ data: { product: { create: { name, pricePerUnit: 5 } } } });",
        "await db.vendor.update({ where: { id }, data: { products: { update: { where, data: { priceTier2: v } } } } });",
      ]) {
        expect(writesPackColumns(src)).toBe(true);
      }
    });
    it("the AndReturn bulk writes count (R-1268 M1: createManyAndReturn, updateManyAndReturn)", () => {
      for (const src of [
        "await tx.product.updateManyAndReturn({ where, data: { pricePerUnit: 5 } });",
        "await tx.productUnit.createManyAndReturn({ data: [{ productId, label, priceTier2: 4 }] });",
      ]) {
        expect(writesPackColumns(src)).toBe(true);
      }
    });
    it("the two invoice files are not writers, and the lists do not hold them", () => {
      const fp = [
        "apps/api/src/invoices/invoice-display-unit.ts",
        "apps/api/src/invoices/invoice-restriction-lines.ts",
      ];
      expect(found.filter((f) => fp.includes(f))).toEqual([]);
      expect(LISTED.filter((f) => fp.includes(f))).toEqual([]);
    });
  });

  it("the scan does see the known writers (a broken scan would pass vacuously)", () => {
    expect(found).toEqual(
      expect.arrayContaining(["apps/api/src/products/product-units.service.ts"]),
    );
  });
});
