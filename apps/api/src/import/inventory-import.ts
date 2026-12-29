import { BadRequestException } from "@nestjs/common";
import { MovementType, Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import { baseLabelOf, packFactorOf, packLabelOf } from "@routeflow/pricing";
import type {
  InventoryImportResult,
  InventoryImportRow,
  InventoryImportRowExpectation,
} from "@routeflow/types";
import type { PrismaService } from "../prisma/prisma.service";
import { STOCK_TX_OPTIONS } from "../common/product-locks";
import { retryStockTx } from "../common/tx-retry";
import { applyStockMovements, type LockedStock } from "../inventory/stock-movements";
import { writeStockAdjusted, writeStockCounted } from "../inventory/stock-audit";
import { composedProductName } from "../vendor-bills/product-matcher";
import { parseImportNumber } from "./parse-import-number";
import { normalizeHeader, resolveColumns } from "./import-columns";
import { INVENTORY_IMPORT_COLUMNS } from "./import-column-aliases";
import {
  buildMatchIndex,
  prefetchMatchCandidates,
  resolveProduct,
  type MatchCandidate,
} from "./import-product-match";
import {
  clockWords,
  describeRows,
  readMovesAfter,
  STOCK_AS_OF_HEADER,
  withTime,
  type StockFilePage,
} from "./stock-file-time";
import { tenantTimeZone } from "../common/tenant-time-zone";

/** What the inventory import needs from ImportService: the tenant Prisma client and its CSV and row-error helpers. */
export interface InventoryImportDeps {
  prisma: PrismaService;
  parseCsv: (buffer: Buffer) => any[];
  pushRowError: (errors: string[], label: string, e: unknown) => void;
}

export interface InventoryImportOptions {
  /** Plan only: resolve and read every row, write nothing (the commit re-runs the same plan). */
  dryRun?: boolean;
  /** The preview's per-row expectations, carried back by the commit (drift rule). */
  expect?: InventoryImportRowExpectation[];
  /** W-3418: what the stock file page sent along. Absent (an old page, the API) = every figure as before. */
  page?: StockFilePage;
}

/**
 * The commit's `expect` form field: a JSON list of the preview's rows ({ row, productId, kind, factor, fromPieces }).
 * Absent or empty = no expectations (a plain commit). Anything malformed is a 400, never a silent plain commit.
 */
export function parseInventoryExpectations(
  raw: string | undefined | null,
): InventoryImportRowExpectation[] | undefined {
  if (raw === undefined || raw === null || raw.trim() === "") return undefined;
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    throw new BadRequestException("expect must be the preview's rows as JSON");
  }
  const ok = (e: any) =>
    e &&
    Number.isInteger(e.row) &&
    typeof e.productId === "string" &&
    typeof e.kind === "string" &&
    Number.isInteger(e.factor) &&
    typeof e.fromPieces === "number" &&
    Number.isFinite(e.fromPieces);
  if (!Array.isArray(list) || !list.every(ok)) {
    throw new BadRequestException(
      "expect must list { row, productId, kind, factor, fromPieces } for each previewed row",
    );
  }
  return list.map((e: any) => ({
    row: e.row,
    productId: e.productId,
    kind: e.kind,
    factor: e.factor,
    fromPieces: e.fromPieces,
  }));
}

/** FAMILY containers and RECIPE products hold no stock of their own (S6). */
const NO_STOCK_KINDS = ["FAMILY", "RECIPE"] as const;

const STOCK_ALIASES = new Set(
  (INVENTORY_IMPORT_COLUMNS.find((c) => c.field === "stock")?.aliases ?? []).map(normalizeHeader),
);
const STOCK_WORDS = (INVENTORY_IMPORT_COLUMNS.find((c) => c.field === "stock")?.aliases ?? []).join(
  ", ",
);

/** Owner box 6 recommendation, the one skip line for a row that names several products. */
const AMBIGUOUS = "matches more than one product. Add a SKU or Product ID column to choose one.";

/**
 * Exactly one stock column: none, or two different stock headers (say `Closing Stock` and `Stock`), is a 400 that
 * names the accepted headers, because the importer would have to guess which figure is the count.
 */
function stockHeaderOf(headers: string[]): string {
  const found = headers.filter((h) => STOCK_ALIASES.has(normalizeHeader(h)));
  if (found.length === 0) {
    throw new BadRequestException(
      `No stock column in this file. Name the stock column one of: ${STOCK_WORDS}.`,
    );
  }
  if (found.length > 1) {
    throw new BadRequestException(
      `This file has ${found.length} stock columns (${found.join(", ")}). Keep one of: ${STOCK_WORDS}.`,
    );
  }
  return found[0];
}

const cell = (row: Record<string, string | undefined>, header: string | undefined) =>
  header === undefined ? "" : String(row[header] ?? "").trim();

const num = (v: unknown) => Number(v ?? 0);

/**
 * Stock levels import (a Zoho Stock Summary or any file with one stock column; B1562-B1567, import-stock decision
 * 2026-12-02). Every figure is pieces (PR-1). Each row resolves to ONE product through the shared resolver; a row
 * that matches nothing, several products, a family or a recipe is skipped and listed with its reason. Nothing is ever
 * created (owner answer 1). A blank or unreadable stock cell skips the row: stock is never set from a missing figure.
 *
 * `dryRun` returns the plan and writes nothing. A commit re-runs the whole plan (fresh match, fresh pack, delta from
 * the LOCKED row), never replays preview numbers; when it carries the preview's expectations, a row whose product,
 * kind or pack changed is refused, and a row whose stock moved since the preview is still written and reported.
 */
export async function importInventory(
  deps: InventoryImportDeps,
  buffer: Buffer,
  userId: string,
  opts: InventoryImportOptions = {},
): Promise<InventoryImportResult> {
  const dryRun = !!opts.dryRun;
  const rows = deps.parseCsv(buffer);
  const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
  const result: InventoryImportResult = {
    dryRun,
    importId: dryRun ? null : randomUUID(),
    updated: 0,
    created: 0,
    skipped: 0,
    errors: [],
    rows: [],
    unmatched: [],
  };
  if (rows.length === 0) return result;

  const stockHeader = stockHeaderOf(headers);
  const { byField } = resolveColumns(headers, INVENTORY_IMPORT_COLUMNS);
  const index = buildMatchIndex(await prefetchMatchCandidates(deps.prisma));
  const expectations = new Map((opts.expect ?? []).map((e) => [e.row, e]));
  const reference = result.importId ? `stock-import:${result.importId}` : null;
  const page = opts.page;
  const zone = (page && (await tenantTimeZone(deps.prisma))) ?? "UTC";
  const asOfHeader = headers.find(
    (h) => normalizeHeader(h) === normalizeHeader(STOCK_AS_OF_HEADER),
  );
  const asOf = new Map<number, string>();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as Record<string, string | undefined>;
    const line = i + 2; // the header is line 1
    const keys = {
      id: cell(row, byField.id),
      sku: cell(row, byField.sku),
      barcode: cell(row, byField.barcode),
      name: cell(row, byField.name),
    };
    const label = keys.name || keys.sku || keys.barcode || keys.id || `Row ${line}`;
    const planRow: InventoryImportRow = {
      row: line,
      label,
      status: "skipped",
      reason: null,
      productId: null,
      productName: null,
      kind: null,
      inactive: false,
      fromPieces: null,
      toPieces: null,
      factor: null,
      labels: null,
      cases: null,
      largeChange: false,
      drift: null,
    };
    result.rows.push(planRow);
    const skip = (reason: string, status: "skipped" | "refused" = "skipped") => {
      planRow.status = status;
      planRow.reason = reason;
      result.skipped++;
      result.errors.push(`${label}: ${reason}`);
    };

    if (!keys.id && !keys.sku && !keys.barcode && !keys.name) {
      skip("no Product ID, SKU, barcode or item name");
      continue;
    }
    // A summary row of a stock report carries a comma-formatted figure in its SKU cell.
    if (keys.sku.includes(",")) {
      skip("SKU looks like a report total, not a product code");
      continue;
    }
    const rawStock = cell(row, stockHeader);
    if (!rawStock) {
      skip(`blank ${stockHeader} cell; stock left as it is`);
      continue;
    }
    const closing = parseImportNumber(rawStock);
    if (isNaN(closing)) {
      skip(`${stockHeader} "${rawStock}" is not a number; stock left as it is`);
      continue;
    }
    planRow.toPieces = closing;
    // C11 (owner box 2 pending, kept): a code-less row named like a report summary line is skipped, now with a reason.
    const lowerName = keys.name.toLowerCase();
    if (
      !keys.id &&
      !keys.sku &&
      !keys.barcode &&
      (lowerName.includes("invoice") ||
        lowerName.includes("purchase") ||
        lowerName.includes("account"))
    ) {
      skip(
        'name contains "invoice", "purchase" or "account", read as a report summary row; add its SKU to count it',
      );
      continue;
    }

    const outcome = resolveProduct(index, keys, { refuseKinds: NO_STOCK_KINDS });
    if (outcome.kind === "none") {
      const reason = outcome.by === "id" ? "Product ID matches no product" : "matched no product";
      skip(reason);
      result.unmatched.push({ row: line, label, reason });
      continue;
    }
    if (outcome.kind === "ambiguous") {
      skip(AMBIGUOUS);
      continue;
    }
    const product: MatchCandidate = outcome.product;
    // R-1127 / R-914 (2): a SKU that matched nothing never falls through to a name OR barcode hit carrying another
    // SKU (the products import's I1 and W1 rules); the row is unmatched and writes nothing (owner: skip unmatched).
    const rowSku = (keys.sku ?? "").trim();
    if (
      (outcome.by === "name" || outcome.by === "barcode") &&
      rowSku &&
      product.sku &&
      product.sku.toLowerCase() !== rowSku.toLowerCase()
    ) {
      const via = outcome.by === "name" ? "name" : `barcode ${(keys.barcode ?? "").trim()}`;
      const reason = `SKU ${rowSku} not found; ${via} matches a product with SKU ${product.sku}`;
      skip(reason);
      result.unmatched.push({ row: line, label, reason });
      continue;
    }
    planRow.productId = product.id;
    planRow.productName = composedProductName(product);
    planRow.kind = product.kind;
    if (outcome.kind === "refused") {
      skip(
        product.kind === "FAMILY"
          ? "a family holds no stock of its own; count its variants"
          : "a recipe holds no stock of its own",
      );
      continue;
    }
    // Owner box 1 pending: an inactive product's stock is written exactly as today, and the row says it is inactive.
    planRow.inactive = outcome.kind === "inactive";
    const factor = packFactorOf(product);
    planRow.factor = factor;
    planRow.labels = {
      pack: packLabelOf(product),
      piece: baseLabelOf(product),
    };
    const previewFrom = num(product.currentStock);
    planRow.fromPieces = previewFrom;
    planRow.largeChange = previewFrom > 0 && closing > previewFrom * 10;

    if (dryRun) {
      asOf.set(line, cell(row, asOfHeader));
      planRow.status = closing === previewFrom ? "unchanged" : "set";
      continue;
    }

    const expected = expectations.get(line);
    if (
      expected &&
      (expected.productId !== product.id ||
        expected.kind !== product.kind ||
        expected.factor !== factor)
    ) {
      planRow.fromPieces = null;
      skip(
        "the product, its kind or its pack changed since the preview; preview the file again",
        "refused",
      );
      continue;
    }

    // W-3418: the page showed this row as staying at RouteFlow's own figure, or the person said to leave it.
    if (page?.leave.has(line)) {
      planRow.status = "unchanged";
      continue;
    }

    try {
      // B568 / SA-927: the counter move and its ADJUSTMENT row are ONE stock transaction, under the Product row lock,
      // from the LOCKED stock (a sale that committed after the reads above survives: the delta is `closing - locked`).
      // A zero delta writes nothing. A movement failure rolls the counter back with it.
      const productId = product.id;
      const tenantId = deps.prisma.getTenantId();
      let lockedFrom = previewFrom;
      let moveQty = new Prisma.Decimal(0);
      let target = closing;
      await retryStockTx("import.importInventory", () =>
        deps.prisma.tenantTransaction(async (tx: any) => {
          const applied = await applyStockMovements(
            tx,
            tenantId as string,
            async (lockedRows) => {
              const locked = (lockedRows.get(productId) as LockedStock).currentStock;
              lockedFrom = Number(locked);
              if (page?.time.has(line)) {
                const moves = await readMovesAfter(tx, tenantId as string, [productId], page.saved);
                planRow.file = withTime(closing, lockedFrom, moves, page.saved, zone);
                target = planRow.file.figure;
              }
              moveQty = new Prisma.Decimal(target).minus(locked);
              return [
                {
                  productId,
                  type: MovementType.ADJUSTMENT,
                  quantity: moveQty,
                  average: "keep",
                  reference,
                  notes: "Zoho stock sync",
                  performedById: userId,
                },
              ];
            },
            { productIds: [productId] },
          );
          // W-1504 PR2: setting stock to a closing figure is a count; its row commits with the movement.
          await writeStockAdjusted(tx, {
            tenantId: tenantId as string,
            planned: [{ quantity: moveQty }],
            applied,
            performedById: userId,
            via: "IMPORT",
          });
          // W-3410: a figure that fits is a count too. Not when the row stayed at RouteFlow's own figure.
          if (moveQty.isZero() && !planRow.file?.own)
            await writeStockCounted(tx, {
              tenantId: tenantId as string,
              productId,
              stock: target,
              performedById: userId,
              via: "IMPORT",
            });
        }, STOCK_TX_OPTIONS),
      );
      planRow.fromPieces = lockedFrom;
      planRow.largeChange = lockedFrom > 0 && target > lockedFrom * 10;
      planRow.status = target === lockedFrom ? "unchanged" : "set";
      if (expected && expected.fromPieces !== lockedFrom) {
        planRow.drift = `was ${expected.fromPieces} at preview, ${lockedFrom} at commit, set to ${target}`;
      }
      // W-3418: with the page's choices only a row whose stock moved counts; a plain import counts every row, as always.
      if (!page || !moveQty.isZero()) result.updated++;
    } catch (e: unknown) {
      planRow.status = "skipped";
      planRow.reason = "import failed";
      if (planRow.file) planRow.file.says = []; // nothing was written: the reason, and no figure
      deps.pushRowError(result.errors, label, e);
      result.skipped++;
    }
  }

  if (dryRun && page) {
    const tenantId = deps.prisma.getTenantId() as string;
    await describeRows(deps.prisma.forTenant(), tenantId, result.rows, asOf, page, zone);
    result.saved = { at: page.saved.toISOString(), clock: clockWords(page.saved, zone) };
  }
  return result;
}
