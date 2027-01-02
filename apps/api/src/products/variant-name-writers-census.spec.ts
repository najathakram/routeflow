import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { callBlocks, productDataLiterals, WRITE_METHODS } from "./tripwire-scan";
import {
  NORMALISER_CALL,
  nameWrites,
  prismaNameWrites,
  rawSqlNameWrites,
  stripComments,
  summarise,
} from "./variant-name-census-scan";

/**
 * B1 (SA ruling) STRUCTURAL census: `product-variant-name.ts` is the ONE place that decides what a variant stores. Since
 * W-3743 that is a complete name with the flavor beside it (`variantNameWrite`); an old short row keeps its BARE label.
 * Every non-spec source file that WRITES a variant's name / variantName must call it (the call counts are pinned), route
 * through a service that does, or sit on the reasoned ALLOWED list. A new writer on none of the lists is red, so it cannot
 * quietly re-open the "Acme - Acme - Classic" corruption.
 *
 * A "writer file" is any non-spec file under src/ that has: (1) a `product|products` write call (create / update / upsert /
 * createMany / updateMany) whose block names `variantName` or `parentProductId`; (2) a `data.variantName =` assignment; (3) a
 * `variantName:` object key that is not a type annotation or a `true` select flag; or (4) the rule's name, from any import.
 */
const SRC = join(__dirname, "..");
const API = join(SRC, "..");
const strip = stripComments;

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const f = join(dir, n);
    if (statSync(f).isDirectory()) walk(f, out);
    else if (
      /\.ts$/.test(n) &&
      !/\.(spec|test|fake-tx)\.ts$|\.d\.ts$/.test(n) &&
      !/fixtures/.test(n)
    )
      out.push(f);
  }
  return out;
}

/** Files that call the normaliser directly: the EXACT call count is pinned. */
const GUARDED: Record<string, { calls: number; why: string }> = {
  "products/products.service.ts": {
    calls: 6,
    why: "create() and update() strip dto.name / dto.variantName before the name guard, then variantNameWrite decides name, flavor and mark; stripParentPrefix only words a refusal; bulkAssignParent (via assignToParent), make-variant, link-existing, the web save, the mobile edit and the import create/update all reach one of the two",
  },
  "products/product-families.service.ts": {
    calls: 7,
    why: "createFamily (the grid's variants), updateVariants add rows and update (rename) rows; variantNameWrite then gives an added row its complete name and a renamed row its name, flavor and mark (the grid's cell is the flavor); stripParentPrefix only orders the name locks",
  },
  "products/family-rename.ts": {
    calls: 5,
    why: "W-3743: planFamilyRename (the lock pass, and the write pass before and after it reads who has the new names outside the family) asks followFamily, which changes the beginning of a flavor's complete name with its family's; stripParentPrefix only words the name locks",
  },
  "inventory/inventory.service.ts": {
    calls: 3,
    why: "the stock split's new variant: the collision check and the created row both use the bare label, and variantNameWrite makes the complete name of it",
  },
};

/** Files that write ONLY through ProductsService.create / update (which are GUARDED above). */
const ROUTED: Record<string, string> = {
  "catalog-copy/catalog-copy.service.ts":
    "SA-1027: readSource maps the source's variantName into the plan row and createProduct hands the input catalog-copy.plan.ts builds to ProductsService.create (reparentVia import); it writes no Product row of its own",
  "import/variant-resolution.service.ts":
    "createVariant hands the variant to ProductsService.create (the import and scan 'new variant' choice); it writes no variant label of its own",
};

/** Files that match the scan but never write a variant label, each with the reason. */
const ALLOWED: Record<string, string> = {
  "catalog-copy/catalog-copy.plan.ts":
    "SA-1027: the pure plan builds ProductsService.create's input (an old short row's label, or a complete name with its flavor); it calls no writer and touches no database",
  "import/import.service.ts":
    "SA-823 PR-2: a Family row's new variant is built as a create() dto (the planner's name and flavor) and handed to ProductsService.create; it writes no Product row itself",
  "products/product-variant-name.ts":
    "W-3743: hands the ONE rule on from @routeflow/pricing; it touches no database",
  "buyer/buyer-catalog-where.ts": "a search filter on variantName (read)",
  "common/safe-text-cell.ts": "the field-label map for the formula-lead refusal copy",
  "common/text-cell-guards.ts": "the formula-lead guard: reads the candidate name, writes nothing",
  "customers/customer-order-suggestions.service.ts":
    "response mapper: copies variantName out (read)",
  "documents/receipt-model.ts": "response mapper: copies variantName out (read)",
  "inventory/purchase-order-pdf-model.ts":
    "W-1477 S3a: the PO PDF model's input type names the line product's variantName / parentProductId (read); it renders the label through productDisplayName and writes no Product row",
  "orders/order-find-one.ts": "a select of variantName (read)",
  "order-templates/buyer-template-view.ts":
    "W-2424: response mapper: copies variantName out for the buyer's line label (read)",
  "orders/change-requests.service.ts":
    "W-2424: a product select for the requested line; the label is only read",
  "product-labels/product-labels.service.ts": "a select of variantName (read)",
  "products/top-level-list.ts": "W-4027: sorts the staff list's variants by variantName (read)",
  "products/dto/bulk-assign-parent.dto.ts": "the request DTO (validated, then handed to update())",
  "products/product-family-links.service.ts":
    "W-3743: links through bulkAssignParent and undoes through ProductsService.update(), with the names update() stored; its own writes are the heading (createFamilyContainer), an audit row, and joinNew: the names variantNameSave decides",
  "products/family-join.service.ts":
    "W-3743 N6: hands a new product's flavor to ProductFamilyLinksService.joinNew; writes no product row of its own",
  "products/product-parent.ts":
    "writeFamilyAssigned: variantName is AUDIT META on product.family_assigned (SA-823b); writes no product row",
  "import/product-family-import.service.ts":
    "SA-823 PR-2: plans the import's Family rows read-only; name and flavor come from bareVariantLabel and variantNameWrite and are handed to assignToParent / create, so it writes no product row of its own",
  "products/product-category-press.service.ts":
    "W-4027: a select of variantName, to name a product in the answer (read); its updateMany writes only category",
  "products/family-price.ts":
    "propagates PRICE columns to recipes and moves named variants' PRICE columns; writes no name",
  "invoices/invoice-line-name.ts":
    "owner bug 2026-11-01: the shared Prisma select (variantName: true) and the composer for an invoice or estimate LINE description; it only reads a product's bare label through productDisplayName and writes no Product row",
  "import/import-product-match.ts": "W-3743: the import matcher's product select and type (read)",
  "selling-restrictions-admin/rule-target-read.ts":
    "W-3743: composes a rule target's name through productDisplayName (read)",
  "selling-restrictions-admin/rule-targets.service.ts": "W-3743: a select of variantName (read)",
  "vendor-bills/product-matcher.ts":
    "W-3743: composes a bill line's match name through productDisplayName (read)",
  "vendor-bills/vendor-bills.service.ts":
    "W-3743: two product selects for the bill line matcher (read); it writes no variant label",
};

describe("B1 variant-name writer census", () => {
  const files = walk(SRC).map((f) => ({
    rel: relative(SRC, f).split("\\").join("/"),
    text: strip(readFileSync(f, "utf8")),
  }));

  const isWriterFile = (text: string): boolean => {
    if (/\b(?:variantNameWrite|variantNameSave|enterFamily)\b/.test(text)) return true;
    for (const receiver of ["product", "products"]) {
      for (const b of callBlocks(text, receiver, WRITE_METHODS)) {
        if (/variantName|parentProductId/.test(b)) return true;
      }
    }
    return (
      /\bdata\.variantName\s*=(?!=)/.test(text) ||
      /\bvariantName\s*:\s*(?!true\b|string\b|boolean\b|null\b)/.test(text)
    );
  };

  const writerFiles = files.filter((f) => isWriterFile(f.text));
  const known = new Set([...Object.keys(GUARDED), ...Object.keys(ROUTED), ...Object.keys(ALLOWED)]);

  it("every variant-name writer file is on a list: a new one must call the normaliser or be reasoned", () => {
    const unlisted = writerFiles.map((f) => f.rel).filter((r) => !known.has(r));
    expect(unlisted).toEqual([]);
  });

  it("a file that takes the rule straight from the shared package is seen", () => {
    const file = 'import { variantNameSave as save } from "@routeflow/pricing";';
    expect(isWriterFile(file)).toBe(true);
  });

  it("no list row is stale: each listed file still matches the scan", () => {
    const matched = new Set(writerFiles.map((f) => f.rel));
    expect([...known].filter((r) => !matched.has(r))).toEqual([]);
  });

  it.each(Object.entries(GUARDED))(
    "%s calls the ONE normaliser the pinned number of times",
    (rel, row) => {
      const text = files.find((f) => f.rel === rel)!.text;
      expect(text.match(new RegExp(NORMALISER_CALL.source, "g"))?.length ?? 0).toBe(row.calls);
      expect(text).toMatch(/from "(?:\.\.\/products\/|\.\/)product-variant-name"/);
    },
  );

  it.each(Object.entries(ROUTED))("%s writes only through ProductsService", (rel) => {
    const text = files.find((f) => f.rel === rel)!.text;
    expect(text).toMatch(/this\.products\.create\(/);
    // no raw product write of its own that names a variant label
    for (const receiver of ["product"]) {
      for (const b of callBlocks(text, receiver, WRITE_METHODS)) {
        expect(b).not.toMatch(/variantName|parentProductId/);
      }
    }
    expect(productDataLiterals(text).filter((d) => /\b(?:name|variantName)\s*:/.test(d))).toEqual(
      [],
    );
  });

  it.each(Object.keys(ALLOWED))("%s writes no name / variantName of its own", (rel) => {
    const text = files.find((f) => f.rel === rel)!.text;
    expect(productDataLiterals(text).filter((d) => /\b(?:name|variantName)\s*:/.test(d))).toEqual(
      [],
    );
    expect(text).not.toMatch(/\bdata\.(?:variantName|name)\s*=(?!=)/);
  });
});

/**
 * R1 / R2 (SA): the census above is per FILE; this one is per WRITE BLOCK, across `src/` AND `scripts/`, Prisma calls AND
 * raw SQL. A block is one statement that can store a product's `name` / `variantName` (see `variant-name-census-scan.ts`):
 * a `.product.create | update | upsert | createMany | updateMany` whose data literal names the column, spreads a value or is a
 * variable (so it CAN carry one), or a raw `UPDATE "Product" SET name = ...` / `INSERT INTO "Product" (name, ...)`.
 *
 * Each file's blocks are pinned EXACTLY as `"<function>:<op>"`, with a trailing `+` when the ONE normaliser is called earlier
 * in that function. A block with no `+` must be explained in the file's `why`. A new, moved or removed block, a new file
 * with a name writer, or a raw-SQL name write is red until the table accounts for it.
 */
type BlockPin = {
  blocks: Record<string, number>;
  why: string;
  /** every block's data literal names neither parentProductId nor variantName: it can only make a STANDALONE product */
  standalone?: true;
  /** functions in a standalone file that may write a parent or a variant label; every other block stays standalone */
  variantFns?: string[];
};

const BLOCKS: Record<string, BlockPin> = {
  "src/products/products.service.ts": {
    blocks: { "create:create+": 1, "update:update+": 1, "importFromZoho:create": 1 },
    why: "create() and update() call bareVariantNames first (the web save, mobile edit, make-variant, link-existing, assignToParent (bulkAssignParent) and every importer reach them); importFromZoho creates a standalone product (no parentProductId, no variantName)",
  },
  "src/products/product-families.service.ts": {
    blocks: {
      "createFamily:create+": 1,
      "createFamilyContainer:create": 1,
      "updateVariants:create+": 1,
      "updateVariants:update+": 1,
    },
    why: "the grid's variants (createFamily) and added and renamed rows (updateVariants); the variants this editor creates, in createFamily and as updateVariants' added rows, each write a product.family_assigned row (via family_editor, SA-823b) through writeFamilyAssigned: bareRowNames runs before each function builds its rows, and variantNameWrite gives name, flavor and mark (W-3743). createFamilyContainer is the ONE FAMILY writer: a bare container name, parentProductId null, never a variant label; its callers ran assertSafeProductNames and reserveFamilyName",
  },
  "src/products/product-family-links.service.ts": {
    blocks: { "joinNew:updateMany+": 1 },
    why: "W-3743 N6, joinNew: new products join a family: name, flavor and mark from variantNameSave, only for rows in no family",
  },
  "src/products/family-rename.ts": {
    blocks: { "renameFlavors:updateMany+": 1 },
    why: "W-3743: inside the family's own save; each name comes from planFamilyRename, which asks followFamily; flavor and mark stay as they are",
  },
  "src/inventory/inventory.service.ts": {
    blocks: {
      "createVariantRowInTx:create+": 1,
    },
    why: "the stock split's new variant is built from bareVariantLabel and variantNameWrite; the stock / cost writes moved to inventory/stock-movements.ts (SA-927, its own entry)",
  },
  "src/products/family-price.ts": {
    blocks: { "propagateFamilyPrice:updateMany": 1 },
    why: "propagates the five PRICE columns to recipes; moves a named variant's PRICE columns (SA-1082 A-1); writes no name",
  },
  "src/products/product-code-release.ts": {
    blocks: { "releaseLive:update": 1, "restoreProductCodes:update": 1 },
    why: "nulls / restores sku, barcode and unitSku (data is a built code patch); writes no name",
  },
  "src/inventory/testing/count-db-harness.ts": {
    blocks: { "afterAll:createMany": 1 },
    why: "test harness: seeds standalone 'Widget' products for the inventory count db specs",
    standalone: true,
  },
  "src/inventory/testing/order-stock-world.ts": {
    blocks: { "buildOrderStockWorld:create": 1 },
    why: "test fixture: seeds a standalone product for the order-stock db specs (B284), never production",
    standalone: true,
  },
  "src/inventory/testing/sa802-world.ts": {
    blocks: { "afterAll:create": 1 },
    why: "test fixture: seeds a standalone product for the SA-802 / SA-828 db specs (qa-sa802-*), never production",
    standalone: true,
  },
  "src/invoices/testing/issued-edit-db-harness.ts": {
    blocks: { "afterAll:create": 1 },
    why: "test harness: seeds a standalone product for the IF-2a issued-edit db specs (its own qa-* tenants only), never production",
    standalone: true,
  },
  "src/orders/testing/units-fold-db-harness.ts": {
    blocks: { "seedFoldTenant:create": 1 },
    why: "test fixture: seeds standalone products for the D3 units-fold db specs (qa-ufold-* tenants), never production",
    standalone: true,
  },
  "src/import/variant-resolution.service.ts": {
    blocks: { "completeSetup:update": 1 },
    why: "completes an import-created product's price / unit / unitsPerBox / category with conditional spreads (`...(dto.x !== undefined && { x })`, surfaced by the parenthesised-spread rule); the dto has no name field and the row's label is never touched",
  },
  "src/inventory/stock-movements.ts": {
    blocks: { "applyStockMovements:update": 1 },
    why: "SA-927: the one stock writer. Its single product.update writes currentStock (absolute) and, when a receipt or reversal moved it, averageCost and standardCost (conditional spreads, surfaced by the parenthesised-spread rule); it writes no name",
  },
  "prisma/seed.ts": {
    blocks: { "main:upsert": 1 },
    why: "the Prisma dev seed upserts its fixed standalone catalogue by id (create-only; update is {})",
    standalone: true,
  },
  "scripts/e2e-seed.js": {
    blocks: {
      "ensureCommerceFixtures:upsert": 6,
      "ensureBetaStateFixtures2:upsert": 1,
      "ensureUnitsFixture:upsert": 2,
      "ensureVariantFixture:upsert": 2,
      "ensureBackorderFixture:create": 1,
      "ensureInvoiceLedTenant:upsert": 1,
    },
    why: "seeds standalone e2e fixture products; W-1526 adds the second commerce upsert, the E2E-FIX-ESPRESSO tier-editor product: a standalone row (sku, name, unit, price, stock; no parentProductId, no variantName); W-1859 adds the third, E2E-FIX-RESTRICTED for the BETA harness, standalone the same way; W-2423 adds E2E-FIX-FREIGHT in ensureBetaStateFixtures2, local database only, standalone the same way; W-2424 adds ensureVariantFixture: the E2E-FIX-FAMILY family (no parent) and its one variant E2E-FIX-FAMILY-MANGO, whose name and variantName are both the bare label Mango, written straight to the table in test tenants only; W-2602 adds E2E-FIX-LED in ensureInvoiceLedTenant, local database only, standalone the same way; W-3581 adds E2E-FIX-PACKCOST (a pack-sized stored cost for the BETA bill scan), standalone the same way",
    standalone: true,
    variantFns: ["ensureVariantFixture"],
  },
  "scripts/reset-and-seed.ts": {
    blocks: { "main:create": 12 },
    why: "local-dev reseed of standalone products",
    standalone: true,
  },
  "scripts/reset-seed.js": {
    blocks: { "main:create": 1 },
    why: "local-dev reseed of a standalone product",
    standalone: true,
  },
  "scripts/sales-facts-timing.ts": {
    blocks: { "main:createMany": 1 },
    why: "timing harness seed of standalone synthetic products",
    standalone: true,
  },
  "scripts/seed-marketing-screenshot-products.js": {
    blocks: { "seedProducts:create": 1, "seedProducts:update": 1 },
    why: "marketing screenshot seed of standalone products",
    standalone: true,
  },
  "scripts/seed-test-catalog.js": {
    blocks: { "main:create": 1, "main:update": 1 },
    why: "test-tenant catalog seed of standalone products",
    standalone: true,
  },
  "scripts/demo-seed.js": {
    blocks: { "copyProducts:update": 1, "copyProducts:createMany": 1 },
    why: "copies a source tenant's STORED name / variantName / nameIsWhole verbatim and re-links the parent; it composes nothing",
  },
};

function walkAll(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === "dist") continue;
    const f = join(dir, n);
    if (statSync(f).isDirectory()) walkAll(f, out);
    else if (/\.(ts|js|mjs|cjs)$/.test(n) && !/\.(spec|test|fake-tx)\.|\.d\.ts$/.test(n))
      out.push(f);
  }
  return out;
}

describe("B1 variant-name write-block census (R1 per block, R2 raw SQL + name-only writers, src + scripts)", () => {
  // src + scripts, plus the Prisma seed (it runs against real databases and upserts products)
  const scanned = [
    ...["src", "scripts"].flatMap((d) => walkAll(join(API, d))),
    join(API, "prisma", "seed.ts"),
  ]
    .map((f) => {
      const text = strip(readFileSync(f, "utf8"));
      return { rel: relative(API, f).split("\\").join("/"), text, blocks: nameWrites(text) };
    })
    .filter((f) => f.blocks.length > 0);

  it("every file with a name-writing block is pinned, and no pinned file is stale", () => {
    expect(scanned.map((f) => f.rel).sort()).toEqual(Object.keys(BLOCKS).sort());
  });

  it.each(Object.entries(BLOCKS))("%s: the blocks are exactly the pinned ones", (rel, pin) => {
    const found = summarise(scanned.find((f) => f.rel === rel)?.blocks ?? []);
    expect(found.byFn).toEqual(pin.blocks);
    expect(found.blocks).toBe(Object.values(pin.blocks).reduce((a, b) => a + b, 0));
    expect(found.normalised).toBe(
      Object.entries(pin.blocks)
        .filter(([k]) => k.endsWith("+"))
        .reduce((a, [, n]) => a + n, 0),
    );
    // an unnormalised block needs its reason on the row
    if (found.normalised < found.blocks) expect(pin.why.length).toBeGreaterThan(20);
  });

  it.each(Object.entries(BLOCKS).filter(([, p]) => p.standalone))(
    "%s: no block names a parent or a variant label (standalone products only)",
    (rel, pin) => {
      for (const b of scanned.find((f) => f.rel === rel)!.blocks) {
        if (pin.variantFns?.includes(b.fn)) continue;
        expect(b.data).not.toMatch(/parentProductId|variantName/);
      }
    },
  );

  it("no raw SQL writes a product name today (R2): a new one must go through the normaliser or be pinned", () => {
    expect(scanned.flatMap((f) => f.blocks).filter((b) => b.kind === "raw")).toEqual([]);
  });

  it("every GUARDED file has at least one normalised block", () => {
    for (const rel of Object.keys(GUARDED)) {
      const f = scanned.find((s) => s.rel === `src/${rel}`)!;
      expect(f.blocks.some((b) => b.normalised)).toBe(true);
    }
  });
});

describe("variant-name-census-scan: detection (fixtures)", () => {
  const prisma = (s: string) =>
    prismaNameWrites(s).map((b) => `${b.fn}:${b.op}:${b.why}${b.normalised ? "+" : ""}`);

  it("finds a name-only rename, an upsert, a createMany, a spread and a data variable; ignores other columns", () => {
    const src = `
  async rename(id: string, name: string) {
    return this.prisma.product.update({ where: { id }, data: { name } });
  }
  async stock(id: string) {
    return this.prisma.product.update({ where: { id }, data: { currentStock: 1, category: "x" } });
  }
  async seed() {
    await this.prisma.product.upsert({ where: { id: "1" }, create: { name: "A" }, update: { price: 1 } });
    await this.prisma.product.createMany({ data: [{ name: "A" }] });
    await this.prisma.product.create({ data: { ...dto } });
    await this.prisma.product.updateMany({ where: {}, data: patch });
    await this.prisma.product.update({ where: { name: "A" }, data: { isActive: false } });
  }`;
    expect(prisma(src)).toEqual([
      "rename:update:key",
      "seed:upsert:key",
      "seed:createMany:key",
      "seed:create:spread",
      "seed:updateMany:opaque",
    ]);
  });

  it("M1: finds createManyAndReturn and updateManyAndReturn (Prisma 7)", () => {
    const src = `
  async a() {
    await tx.product.createManyAndReturn({ data: [{ name: "A" }] });
  }
  async b() {
    await tx.product.updateManyAndReturn({ where: {}, data: { name: "B" } });
  }
  async c() {
    await tx.product.updateManyAndReturn({ where: {}, data: { isActive: false } });
  }`;
    expect(prisma(src)).toEqual(["a:createManyAndReturn:key", "b:updateManyAndReturn:key"]);
    expect(WRITE_METHODS).toEqual(
      expect.arrayContaining(["createManyAndReturn", "updateManyAndReturn"]),
    );
  });

  it("M2: a call with NO data key (a built args object) is opaque, like a data variable", () => {
    const src = `
  async a(dto: D) {
    await tx.product.update(buildVariantPatch(dto));
  }
  async b(args: A) {
    await tx.product.create(args);
  }
  async c() {
    await tx.product.updateMany(this.argsFor("x"));
  }
  async d() {
    await tx.product.update({ where: { id }, select: { id: true } });
  }`;
    expect(prisma(src)).toEqual([
      "a:update:opaque",
      "b:create:opaque",
      "c:updateMany:opaque",
      "d:update:opaque",
    ]);
  });

  it("M2: an upsert missing its create or its update literal is opaque", () => {
    const src = `
  async a() {
    await tx.product.upsert({ where: { id }, update: { price: 1 } });
  }
  async b() {
    await tx.product.upsert({ where: { id }, create: { price: 1 } });
  }
  async c() {
    await tx.product.upsert(args);
  }
  async d() {
    await tx.product.upsert({ where: { id }, create: { price: 1 }, update: { price: 2 } });
  }`;
    expect(prisma(src)).toEqual(["a:upsert:opaque", "b:upsert:opaque", "c:upsert:opaque"]);
  });

  it("M2: a spread of a parenthesised cast is a spread; a literal without one is not", () => {
    const src = `
  async a(dto: D) {
    await tx.product.update({ where: { id }, data: { ...(dto as Prisma.ProductUpdateInput) } });
  }
  async b(dto: D) {
    await tx.product.create({ data: { price: 1, ...(dto.extra ?? {}) } });
  }
  async c() {
    await tx.product.create({ data: { price: 1 } });
  }`;
    expect(prisma(src)).toEqual(["a:update:spread", "b:create:spread"]);
  });

  it("marks a block normalised only when the normaliser is called earlier in the SAME function", () => {
    const src = `
  async a(dto: D) {
    bareRowNames(dto.rows, "x");
    await this.prisma.product.create({ data: { name: dto.rows[0].name } });
  }
  async b(dto: D) {
    await this.prisma.product.create({ data: { name: dto.name } });
  }
  async c(dto: D) {
    await this.prisma.product.create({ data: { name: dto.name } });
    bareVariantLabel(dto.name, "x");
  }`;
    expect(prisma(src)).toEqual(["a:create:key+", "b:create:key", "c:create:key"]);
  });

  it("finds raw SQL name writes ($executeRaw, pg client .query, plain template) and ignores other columns and WHERE name", () => {
    const sql = (s: string) => rawSqlNameWrites(stripComments(s)).map((b) => b.op);
    expect(sql('await tx.$executeRaw`UPDATE "Product" SET name = ${n} WHERE id = ${id}`;')).toEqual(
      ["UPDATE"],
    );
    expect(
      sql(
        'await c.query(`UPDATE "Product" SET "variantName" = $1, "updatedAt" = now() WHERE id = $2`, [v, id]);',
      ),
    ).toEqual(["UPDATE"]);
    expect(
      sql(
        'await db.$executeRawUnsafe(`UPDATE "Product" AS p SET sku = x.sku, name = x.name FROM (VALUES (1)) x WHERE p.id = x.id`);',
      ),
    ).toEqual(["UPDATE"]);
    expect(
      sql(
        'await c.query(`INSERT INTO "Product" (id, "tenantId", name, sku) VALUES ($1,$2,$3,$4)`);',
      ),
    ).toEqual(["INSERT"]);
    expect(sql('await c.query(`UPDATE "Product" SET category = $1 WHERE name = $2`);')).toEqual([]);
    expect(sql('await c.query(`UPDATE "Product" SET "stockLevel" = 0 WHERE id = $1`);')).toEqual(
      [],
    );
    expect(sql('// UPDATE "Product" SET name = 1\nconst x = 1;')).toEqual([]);
    // a schema-qualified table is the same table
    expect(
      sql('await tx.$executeRaw`UPDATE public."Product" SET name = ${n} WHERE id = ${id}`;'),
    ).toEqual(["UPDATE"]);
    expect(
      sql('await c.query(`UPDATE "public"."Product" AS p SET "variantName" = $1 WHERE id = $2`);'),
    ).toEqual(["UPDATE"]);
    expect(
      sql('await c.query(`INSERT INTO public."Product" (id, name) VALUES ($1, $2)`);'),
    ).toEqual(["INSERT"]);
    expect(sql('await c.query(`UPDATE public."ProductPrice" SET name = $1`);')).toEqual([]);
  });
});
