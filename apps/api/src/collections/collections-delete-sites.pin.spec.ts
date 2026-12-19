/**
 * W-2358 / W-2375 pin: every hard delete of an Invoice or Customer row also deals with the collections rows that point at it.
 * CollectionEntry, InvoiceFollowUpState and CustomerCollectionState hold RESTRICT foreign keys, so a delete that ignores them
 * dies as a raw P2003 (a 500, or a script that stops). Walks `apps/api/src` (non-spec, test harnesses included) and
 * `apps/api/scripts`. A delete is a Prisma `invoice.delete(Many)(` / `customer.delete(Many)(` call, or raw SQL
 * `DELETE FROM "Invoice"` / `"Customer"` inside `$executeRaw`, `$queryRaw` or `.query(`. Two checks:
 *   1. exactly the files in COLLECTIONS_DELETE_SITES and COLLECTIONS_TOOL_DELETE_SITES hold a delete (a new site fails until it is listed);
 *   2. per function: every delete is preceded, in the SAME function (or the file's top level), by a collections helper call or
 *      by the inline writes that do the same (entries updated or removed AND the state rows removed).
 * Fixture tests prove the scanner goes red on a function that deletes without handling the rows.
 *
 * Runs in the default unit lane; it reads only the api source and scripts trees.
 */
import * as fs from "fs";
import * as path from "path";
import {
  COLLECTIONS_DELETE_SITES,
  COLLECTIONS_TOOL_DELETE_SITES,
} from "./collections-rows-lifecycle";
import { scanCollectionsDeletes } from "./collections-delete-scan";

const API_ROOT = path.resolve(__dirname, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (
      /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) &&
      !/\.(spec|test)\.[tj]sx?$/.test(entry.name)
    )
      out.push(full);
  }
  return out;
}

const rel = (file: string) => path.relative(API_ROOT, file).split(path.sep).join("/");

describe("W-2375: scanner fixtures (the pin goes red on an unhandled delete)", () => {
  const sites = (src: string) => scanCollectionsDeletes(src);

  it("flags a function that deletes invoices without handling the rows", () => {
    expect(
      sites(`async function wipe(p) {\n  await p.invoice.deleteMany({ where: { tenantId } });\n}`),
    ).toEqual([{ kind: "invoice", line: 2, handled: false }]);
  });

  it("flags a customer delete whose helper sits in ANOTHER function", () => {
    const src = [
      "async function a(tx, t, ids) { await removeCustomerCollectionsRows(tx, t, ids); }",
      "async function b(tx, ids) {",
      "  await tx.customer.deleteMany({ where: { id: { in: ids } } });",
      "}",
    ].join("\n");
    expect(sites(src)).toEqual([{ kind: "customer", line: 3, handled: false }]);
  });

  it("flags a helper call that comes AFTER the delete, or only in a comment", () => {
    const after = `async function f(tx) {\n  await tx.invoice.delete({ where: { id } });\n  await detachInvoiceCollectionsRows(tx, t, [id]);\n}`;
    const hidden = `async function f(tx) {\n  // detachInvoiceCollectionsRows(tx, t, [id]);\n  await tx.invoice.delete({ where: { id } });\n}`;
    expect(sites(after)[0].handled).toBe(false);
    expect(sites(hidden)[0].handled).toBe(false);
  });

  it("flags inline handling that covers the entries but not the state rows", () => {
    const src = `const f = async (p) => {\n  await p.collectionEntry.updateMany({ where: { tenantId }, data: { invoiceId: null } });\n  await p.invoice.deleteMany({ where: { tenantId } });\n};`;
    expect(sites(src)[0].handled).toBe(false);
  });

  it("counts raw SQL deletes in $executeRaw, $queryRaw and .query(", () => {
    const src = [
      "async function f(tx, client) {",
      '  await tx.$executeRaw`DELETE FROM "Invoice" WHERE id = ${id}`;',
      '  await tx.$queryRaw`DELETE FROM "Customer" WHERE id = ${id}`;',
      '  await client.query(`DELETE FROM "Customer" WHERE id = $1`, [id]);',
      "}",
    ].join("\n");
    expect(sites(src).map((s) => [s.kind, s.line, s.handled])).toEqual([
      ["invoice", 2, false],
      ["customer", 3, false],
      ["customer", 4, false],
    ]);
  });

  it("does not count a bare string, a comment, or a collections table with the same prefix", () => {
    const src = [
      "function f(tx) {",
      "  assertReadOnlySql('DELETE FROM \"Invoice\"');",
      "  // await tx.invoice.deleteMany({});",
      '  return tx.$executeRaw`DELETE FROM "CustomerCollectionState" WHERE "tenantId" = ${t}`;',
      "}",
    ].join("\n");
    expect(sites(src)).toEqual([]);
  });

  it("accepts a helper call, the inline pattern, and a top-level script block, each before the delete", () => {
    const helper = `async function f(tx) {\n  await detachInvoiceCollectionsRows(tx, t, ids);\n  await tx.invoice.deleteMany({ where: { id: { in: ids } } });\n}`;
    const inline = [
      "async function f(p) {",
      "  await p.collectionEntry.deleteMany({ where: { tenantId } });",
      "  await p.invoiceFollowUpState.deleteMany({ where: { tenantId } });",
      "  await p.customerCollectionState.deleteMany({ where: { tenantId } });",
      "  await p.invoice.deleteMany({ where: { tenantId } });",
      "  await p.customer.deleteMany({ where: { tenantId } });",
      "}",
    ].join("\n");
    const top = `await prisma.collectionEntry.deleteMany({ where: { customerId: { in: ids } } });\nawait prisma.customerCollectionState.deleteMany({ where: { customerId: { in: ids } } });\nawait prisma.customer.deleteMany({ where: { id: { in: ids } } });`;
    expect(sites(helper).map((s) => s.handled)).toEqual([true]);
    expect(sites(inline).map((s) => s.handled)).toEqual([true, true]);
    expect(sites(top).map((s) => s.handled)).toEqual([true]);
  });

  it("a delete inside a callback needs the handling inside that callback", () => {
    const src = [
      "afterAll(async () => {",
      "  await detachInvoiceCollectionsRows(p, t, ids);",
      "  await Promise.all(ids.map(async (id) => {",
      "    await p.invoice.delete({ where: { id } });",
      "  }));",
      "});",
    ].join("\n");
    expect(sites(src)[0].handled).toBe(false);
  });
});

describe("W-2358 / W-2375: every Invoice and Customer delete site handles the collections rows (repo truth)", () => {
  const files = [...walk(path.join(API_ROOT, "src")), ...walk(path.join(API_ROOT, "scripts"))];
  const found = new Map<string, ReturnType<typeof scanCollectionsDeletes>>();
  for (const file of files) {
    const sites = scanCollectionsDeletes(fs.readFileSync(file, "utf8"));
    if (sites.length > 0) found.set(rel(file), sites);
  }

  it("exactly the listed files delete Invoice or Customer rows (a new site fails until it is listed)", () => {
    expect([...found.keys()].sort()).toEqual(
      [
        ...Object.keys(COLLECTIONS_DELETE_SITES),
        ...Object.keys(COLLECTIONS_TOOL_DELETE_SITES),
      ].sort(),
    );
  });

  it.each([...found.keys()].sort())(
    "%s handles the collections rows in the same function, before every delete",
    (file) => {
      const unhandled = (found.get(file) ?? [])
        .filter((s) => !s.handled)
        .map((s) => `${s.kind}@${s.line}`);
      expect(unhandled).toEqual([]);
    },
  );
});
