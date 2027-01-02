import { randomUUID } from "crypto";
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  Optional,
} from "@nestjs/common";
import type { Prisma, Product } from "@prisma/client";
import type {
  FamilyJoinDto,
  ImportFamilyMatchKey,
  ImportFamilyRowInfo,
  ImportFamilySummary,
  ImportNote,
} from "@routeflow/types";
import { flavorInName, roundMoney } from "@routeflow/pricing";
import { AuditService } from "../audit/audit.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { isTobaccoCategoryName, TOBACCO_CATEGORY_NAME } from "../common/tobacco-category";
import { productCategoryViolation, productNameViolation } from "../common/text-cell-guards";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { PrismaService } from "../prisma/prisma.service";
import { IMPORT_FAMILY_PRICING_ON_MESSAGE, readFamilyPriceMode } from "../products/family-price";
import { familyMark, type FamilyMark } from "../products/family-regulated";
import { productDisplayName, sameName } from "../products/product-display-name";
import { ProductFamiliesService } from "../products/product-families.service";
import { assertValidParent, HAS_VARIANTS_MESSAGE, type ParentDb } from "../products/product-parent";
import {
  enterFamily,
  bareVariantLabel,
  isPrefixOnly,
  stripParentPrefix,
  variantNameWrite,
  type VariantName,
} from "../products/product-variant-name";
import type { CatalogTx } from "../products/product-catalog-sync";
import { nameHolder } from "../products/product-name-rules";
import { ProductsService } from "../products/products.service";
import { familyMarkNote } from "./import-notes";
import type { ParsedRow } from "./import-columns";
import { matchByKeys, matchByName, type productsImportCatalog } from "./products-import-match";

/** SA-823 section 5: the most rows a file with a Family column may carry (it fits the largest known catalog, 2,202). */
export const IMPORT_FAMILY_MAX_ROWS = 2500;

export const IMPORT_FAMILY_NAME_ONLY_REASON =
  "Add the product's id, SKU or barcode to move it into a family.";
export const IMPORT_FAMILY_CLASS_REASON = "A family's items must share their regulated category.";
export const IMPORT_FAMILY_TOBACCO_HINT = "Set Tobacco to Yes to add this to a tobacco family.";
const NEW_TOBACCO_TYPE = "new:tobacco"; // a Yes makes it
/**
 * SA-1193 K7 + A1: the same row when the tenant lacks the Tobacco add-on (with or without a Tobacco column): "Set Tobacco
 * to Yes" would be a false fix. `addonName` is the catalog's name for the add-on (the billing page's), never typed here.
 */
export const importFamilyTobaccoAddonReason = (addonName: string): string =>
  `This is a tobacco family. Adding to it needs the ${addonName} add-on.`;

/** The family a row groups under: an existing container (`id` set) or one this import creates (`id` null). */
export interface FamilyTarget {
  key: string;
  name: string;
  id: string | null;
  state: "existing" | "new";
  /** An INACTIVE, empty family an earlier import made: a re-run reactivates it on the first row that needs it. */
  reactivate?: boolean;
}

/** One file row that carries a Family cell, as the planner needs it. */
export interface FamilyRowInput {
  index: number;
  rowNumber: number;
  family: string;
  variantCell?: string;
  nameCell?: string;
  id?: string;
  sku?: string;
  barcode?: string;
  /** The row's parsed product cells (category, pricePerUnit, isTobacco ...). */
  values: Record<string, unknown>;
}

export type FamilyDecision =
  | { skip: string }
  | {
      skip?: undefined;
      existing: Product | null;
      target: FamilyTarget;
      /** The flavor; blank = none can be read, the name says it all. */
      label: string;
      /** What the product's name becomes (W-3743: the file's name stays the name), and how people see it. */
      names: VariantName;
      shown: string;
      /** The row moves, renames or creates a variant. */
      regroups: boolean;
      info: ImportFamilyRowInfo;
      /** The same row under its next best name, for when this one is taken. */
      next?: FamilyDecision;
      /** W-4043: what a new product is saved with; the type is NEW_TOBACCO_TYPE when create() has to make it. */
      mark?: FamilyMark;
    };

interface NewFamily {
  name: string;
  category: string | null;
  price: number | null;
}

/** The run's family state: the row decisions plus the families this run creates (lazily, on apply). */
export interface FamilyPlan {
  decisions: Map<number, FamilyDecision>;
  newFamilies: Map<string, NewFamily>;
  created: Map<string, { id: string; name: string; assigned: number }>;
  /** W-4027: the one Undo of the import, and the products that came into a family. */
  linkId: string;
  joined: FamilyJoinDto["joined"];
}

/** W-4043: puts the plan's mark for a NEW row into its preview and notes; returns what create() is told (null: a No). */
export function applyPlannedMark(
  fam: Extract<FamilyDecision, { shown: string }> | undefined,
  dto: Record<string, unknown>,
  changes: Record<string, { from: unknown; to: unknown }>,
  notes: ImportNote[],
): FamilyMark | null | undefined {
  const mark = fam?.mark;
  if (!mark) return undefined;
  if (dto.isTobacco === false) return null;
  if (mark.isTobacco !== (dto.isTobacco === true)) {
    changes.isTobacco = { from: null, to: mark.isTobacco };
    notes.push(familyMarkNote(mark.isTobacco));
  }
  if (mark.trackedCategoryId !== NEW_TOBACCO_TYPE) return mark;
  dto.isTobacco = true; // create() makes the type
  return { isTobacco: true, trackedCategoryId: null };
}

type RegClass = { isTobacco: boolean; tracked: string | null };
type FamilyResolution = { skip: string } | { target: FamilyTarget };

/**
 * SA-823 (row 655 PR-2): the Family / Variant name / Product ID columns of the product import. This service only
 * READS (every lookup is forTenant()) and creates / retires the empty family container; every product write goes
 * through ProductsService (assignToParent / create / update / remove) and the one family creator
 * (ProductFamiliesService.createFamilyContainer), so no new writer of a parent link, a FAMILY row or a ProductUnit
 * exists here (family-writers-tripwire.spec.ts pins it).
 */
@Injectable()
export class ProductFamilyImportService {
  private readonly logger = new Logger(ProductFamilyImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly productsService: ProductsService,
    private readonly families: ProductFamiliesService,
    private readonly audit: AuditService,
    @Optional() private readonly featureConfig?: FeatureConfigService,
  ) {}

  private tenant(): string {
    const t = this.prisma.getTenantId();
    if (!t) throw new BadRequestException("No tenant context");
    return t;
  }

  /** The 400 for a file with a regrouping Family column over the row cap (identical in preview and apply). */
  assertRowCap(rowCount: number): void {
    if (rowCount > IMPORT_FAMILY_MAX_ROWS) {
      throw new BadRequestException({
        code: API_ERROR_CODES.IMPORT_FAMILY_TOO_MANY_ROWS,
        message: `A file with a Family column can have at most ${IMPORT_FAMILY_MAX_ROWS} rows (this one has ${rowCount}). Split it into smaller files.`,
        max: IMPORT_FAMILY_MAX_ROWS,
        rows: rowCount,
      });
    }
  }

  /**
   * The 409 for a regrouping file while family pricing (`mixed_packs`) is ON: an adoption would overwrite the product's
   * five price columns, so the whole file is refused before any write.
   */
  async assertPricingOff(): Promise<void> {
    const mode = await readFamilyPriceMode(this.featureConfig, this.tenant());
    if (mode === "on") {
      throw new ConflictException({
        code: API_ERROR_CODES.IMPORT_FAMILY_PRICING_ON,
        message: IMPORT_FAMILY_PRICING_ON_MESSAGE,
      });
    }
  }

  /**
   * An old products export carries Family = the product's CURRENT parent. Such a cell is a no-op, not a regroup: it
   * needs no key and never skips, and the row updates as it always did. Returns the row indexes whose Family cell
   * equals the current family (id, SKU, barcode, then a name that is unique), each with the name to compare with the
   * stored one: bare for an old short row, else as the file has it (the flavor alone is no rename).
   */
  async currentFamilyNoops(
    rows: Array<{
      index: number;
      family: string;
      variantCell?: string;
      nameCell?: string;
      id?: string;
      sku?: string;
      barcode?: string;
    }>,
  ): Promise<Map<number, string | undefined>> {
    const db = this.prisma.forTenant().product;
    const out = new Map<number, string | undefined>();
    // A Variant Name cell states a label (a regroup file, not an export round trip): that row stays a Family row.
    const live = rows.filter((r) => !r.variantCell);
    if (live.length === 0) return out;

    // One read per key kind instead of one per row. Precedence is unchanged: id, else SKU, then barcode, then name.
    const select = {
      id: true,
      sku: true,
      barcode: true,
      name: true,
      variantName: true,
      nameIsWhole: true,
      parentProductId: true,
    } as const;
    const ids = [...new Set(live.flatMap((r) => (r.id ? [r.id] : [])))];
    const skus = [...new Set(live.flatMap((r) => (!r.id && r.sku ? [r.sku] : [])))];
    const barcodes = [...new Set(live.flatMap((r) => (!r.id && r.barcode ? [r.barcode] : [])))];
    /** An old short row is stored bare, a complete name as the file has it or with the family in front. */
    const spellings = (r: (typeof live)[number]) => {
      if (r.id || !r.nameCell) return [];
      const bare = stripParentPrefix(r.nameCell, r.family);
      return [...new Set([bare, r.nameCell, `${r.family} - ${bare}`])];
    };
    const bares = [...new Set(live.flatMap(spellings))];
    const [byId, bySku, byBarcode, byBare] = await Promise.all([
      ids.length ? db.findMany({ where: { id: { in: ids } }, select }) : [],
      skus.length ? db.findMany({ where: { sku: { in: skus } }, select }) : [],
      barcodes.length ? db.findMany({ where: { barcode: { in: barcodes } }, select }) : [],
      bares.length
        ? db.findMany({
            where: {
              OR: bares.map((name) => ({ name: { equals: name, mode: "insensitive" as const } })),
            },
            select,
          })
        : [],
    ]);
    type Hit = (typeof byId)[number];
    const first = (list: Hit[], key: "id" | "sku" | "barcode") => {
      const m = new Map<string, Hit>();
      for (const h of list) {
        const k = h[key];
        if (k != null && !m.has(k)) m.set(k, h);
      }
      return m;
    };
    const idMap = first(byId, "id");
    const skuMap = first(bySku, "sku");
    const barcodeMap = first(byBarcode, "barcode");
    const nameMap = new Map<string, Hit[]>();
    for (const h of byBare) {
      const k = h.name.toLowerCase();
      nameMap.set(k, [...(nameMap.get(k) ?? []), h]);
    }

    const hitOf = (r: (typeof live)[number]): Hit | null => {
      if (r.id) return idMap.get(r.id) ?? null;
      let hit: Hit | null = null;
      if (r.sku) hit = skuMap.get(r.sku) ?? null;
      if (!hit && r.barcode) hit = barcodeMap.get(r.barcode) ?? null;
      if (!hit) {
        // a name matches only when it is unique among the products in a family
        const keys = new Set(spellings(r).map((n) => n.toLowerCase()));
        const same = [...keys]
          .flatMap((k) => nameMap.get(k) ?? [])
          .filter((h) => h.parentProductId);
        if (same.length === 1) hit = same[0];
      }
      return hit;
    };

    const hits = live.map((r) => {
      const hit = hitOf(r);
      return { r, hit, parentId: hit?.parentProductId ?? null };
    });
    const parentIds = [...new Set(hits.flatMap((h) => h.parentId ?? []))];
    const parents = parentIds.length
      ? await db.findMany({ where: { id: { in: parentIds } }, select: { id: true, name: true } })
      : [];
    const parentNames = new Map(parents.map((p) => [p.id, p.name]));
    for (const { r, hit, parentId } of hits) {
      if (!hit || !parentId) continue;
      const parentName = parentNames.get(parentId);
      if (parentName && parentName.trim().toLowerCase() === r.family.trim().toLowerCase()) {
        const isFlavor =
          !!r.nameCell &&
          (sameName(r.nameCell, hit.variantName) ||
            sameName(`${r.family} - ${r.nameCell}`, hit.name));
        const asFiled = isFlavor ? hit.name : r.nameCell;
        out.set(
          r.index,
          hit.nameIsWhole ? asFiled : r.nameCell && stripParentPrefix(r.nameCell, r.family),
        );
      }
    }
    return out;
  }

  /**
   * Decide every Family row before the first write (read-only): the match key (id, then SKU, then barcode; a name never
   * matches), the family (SA-823 section 2 a-d), the variant label, and the in-file guards (a duplicate label skips BOTH rows;
   * the first row of a family sets its regulated class). The preview and the apply run this same method.
   */
  async planRows(
    rows: FamilyRowInput[],
    opts: {
      /**
       * SA-1193 A1-1: what a new plain row meeting a tobacco family reads. The import keys it to the file's one Tobacco
       * entitlement verdict and asks it at most once per file, only when such a row exists. Absent: the hint.
       */
      plainIntoTobaccoReason?: () => Promise<string>;
      /** W-4043: every row of the file, and the catalog it is matched in. */
      file?: (Omit<ParsedRow, "notes"> & { id?: string; family?: string })[];
      catalog?: ReturnType<typeof productsImportCatalog>;
    } = {},
  ): Promise<FamilyPlan> {
    const tenantId = this.tenant();
    const db = this.prisma.forTenant().product;
    const plan: FamilyPlan = {
      decisions: new Map(),
      newFamilies: new Map(),
      created: new Map(),
      linkId: randomUUID(),
      joined: [],
    };
    const familyCache = new Map<string, Promise<FamilyResolution>>();
    const parentNames = new Map<string, string>();

    const resolveFamily = (name: string) => {
      const key = name.toLowerCase();
      let hit = familyCache.get(key);
      if (!hit) {
        hit = this.resolveFamily(name);
        familyCache.set(key, hit);
      }
      return hit;
    };
    const parentName = async (id: string): Promise<string> => {
      let n = parentNames.get(id);
      if (n === undefined) {
        const p = await db.findFirst({ where: { id }, select: { name: true } });
        n = p?.name ?? "another family";
        parentNames.set(id, n);
      }
      return n;
    };

    // A1: per-row resolution
    for (const r of rows) {
      plan.decisions.set(r.index, await this.decide(r, tenantId, resolveFamily, parentName));
    }

    // A2: a name another row or product of the family has makes way for the row's next one ("Family - flavor" at last);
    // two rows that would still show one name are BOTH skipped
    // one item name on several rows of a family names none of its new flavors
    const cells = rows.map((r) => `${r.family}\u0000${r.nameCell}`.toLowerCase());
    const again = new Set(cells.filter((c, n) => cells.indexOf(c) !== n));
    const repeated = new Set(rows.filter((_, n) => again.has(cells[n])).map((r) => r.index));
    let byLabel = new Map<string, number[]>();
    for (let moved = true; moved;) {
      moved = false;
      byLabel = new Map();
      for (const r of rows) {
        const d = plan.decisions.get(r.index)!;
        if (d.skip !== undefined) continue;
        const k = `${d.target.key}\u0000${d.shown.toLowerCase()}`;
        byLabel.set(k, [...(byLabel.get(k) ?? []), r.index]);
      }
      for (const i of [...byLabel.values()].flat()) {
        const d = plan.decisions.get(i) as Extract<FamilyDecision, { target: FamilyTarget }>;
        if (!d.next) continue;
        const { id, key, name } = d.target;
        const shared =
          (!d.existing && repeated.has(i)) ||
          byLabel.get(`${key}\u0000${d.shown.toLowerCase()}`)!.length > 1;
        const excludeIds = d.existing ? [d.existing.id] : [];
        const q = { tenantId, parentProductId: id, name: d.shown, family: name, excludeIds };
        // eslint-disable-next-line no-await-in-loop -- only a row that has another name to go to
        if (shared || (id && (await nameHolder(this.prisma.forTenant(), q)))) {
          plan.decisions.set(i, d.next);
          moved = true;
        }
      }
    }
    for (const indexes of byLabel.values()) {
      if (indexes.length < 2) continue;
      for (const i of indexes) {
        const d = plan.decisions.get(i) as Extract<FamilyDecision, { target: FamilyTarget }>;
        plan.decisions.set(i, {
          skip: `Another row gives ${d.target.name} the same variant name (${d.label || d.shown}). Give each item in a family its own variant name.`,
        });
      }
    }

    // A3: one regulated class per family (SEAM: relax with a compliance ruling). A row's class is what the writer will
    // leave it with: an existing product keeps its own; a NEW variant is created by create(), which takes the parent's.
    const classRef = new Map<string, RegClass | null>();
    const cache = this.classCache();
    const reason = async () =>
      (await opts.plainIntoTobaccoReason?.()) ?? IMPORT_FAMILY_TOBACCO_HINT;
    for (const r of rows) {
      const d = plan.decisions.get(r.index)!;
      if (d.skip !== undefined) continue;
      const cls = d.existing
        ? await this.existingClass(r, d.existing, cache)
        : await this.newVariantClass(r, d.target, cache);
      let ref = classRef.get(d.target.key);
      if (ref === undefined) {
        ref = d.target.id ? await this.siblingClass(d.target.id) : undefined;
        if (ref !== undefined) classRef.set(d.target.key, ref);
      }
      // W-4043: a new row without a No: one type is one class, and a blank cell takes the class of the others
      const cell = r.values.isTobacco;
      const isOpen = !d.existing && cell !== false;
      const isSame =
        ref?.tracked === cls.tracked &&
        (ref.isTobacco === cls.isTobacco || (isOpen && !!cls.tracked));
      const isTaking = isOpen && cell !== true && !cls.isTobacco && !cls.tracked;
      // without the add-on the reason names it
      if (ref && !isSame && !(isTaking && (await reason()) === IMPORT_FAMILY_TOBACCO_HINT)) {
        // a new plain item meeting a tobacco family: the fix is one cell, so say so
        const plainIntoTobacco = !d.existing && ref.isTobacco && !cls.isTobacco && cell !== true;
        plan.decisions.set(r.index, {
          skip: plainIntoTobacco ? await reason() : IMPORT_FAMILY_CLASS_REASON,
        });
        continue;
      }
      if (ref === undefined) classRef.set(d.target.key, cls);
    }

    // W-4043: a new row's mark, worked out once for the preview and the save, from the family as the file leaves it: its
    // main's own, else the one its saved variants share (none saved: its first row's), else what it was before the file
    const isNamed = async (type: string | null) =>
      !!type && isTobaccoCategoryName(await cache.categoryName(type));
    /** What update() leaves a product with; a cell that says what is saved changes nothing. */
    const after = async (saved: FamilyMark, cell: unknown): Promise<FamilyMark> => {
      if (typeof cell !== "boolean" || cell === saved.isTobacco) return saved;
      const type = cell ? ((await cache.tobaccoId()) ?? NEW_TOBACCO_TYPE) : saved.trackedCategoryId;
      return { isTobacco: cell, trackedCategoryId: !cell && (await isNamed(type)) ? null : type };
    };
    const file = opts.file?.some((f) => typeof f.values.isTobacco === "boolean") ? opts.file : [];
    const index = file.length > 0 && (await opts.catalog?.());
    /** The saved product each row of the file is for; a second row of a product is a duplicate, so the first counts. */
    const ids = file.map(({ id, family, values, badCells }) => {
      if (!index || badCells.length > 0) return null;
      const { sku, barcode, name } = values as Record<string, string | undefined>;
      let hit = matchByKeys(index, { id, sku, barcode });
      if (hit.kind === "none" && name && !family) hit = matchByName(index, name, sku);
      return hit.kind === "match" ? hit.id : null;
    });
    const marks = new Map<string, { type: string | null; mark: FamilyMark }>();
    for (const r of rows) {
      const d = plan.decisions.get(r.index)!;
      if (d.skip !== undefined) continue;
      const { id, key } = d.target;
      const plain: FamilyMark = { isTobacco: false, trackedCategoryId: null };
      const own = await after(d.existing ?? plain, r.values.isTobacco);
      let fam = marks.get(key);
      if (!fam) {
        const select = { id: true, isTobacco: true, trackedCategoryId: true };
        const saved = id && (await db.findFirst({ where: { id }, select }));
        const where = { parentProductId: id, isActive: true };
        const variants = id ? await db.findMany({ where, select }) : [];
        // a row that is skipped, or moves its product in or out, doesn't count
        const left = (p: FamilyMark & { id: string }) => {
          const row = ids.indexOf(p.id);
          const plans = plan.decisions.get(row);
          const isOut = plans && (plans.skip !== undefined || plans.target.id !== id);
          return after(p, isOut ? undefined : file[row]?.values.isTobacco);
        };
        const main = saved ? await left(saved) : plain;
        const others = variants.length ? await Promise.all(variants.map(left)) : [own];
        const mark = familyMark(main, others) ?? familyMark(saved || plain, variants) ?? plain;
        const isTobacco = mark.isTobacco || (await isNamed(mark.trackedCategoryId));
        fam = { type: main.trackedCategoryId, mark: { ...mark, isTobacco } };
        marks.set(key, fam);
      }
      const isYes = r.values.isTobacco === true && !fam.type;
      if (!d.existing) plan.decisions.set(r.index, { ...d, mark: isYes ? own : fam.mark });
    }

    // A4: what a NEW family is created with, from the rows the apply will ACCEPT: the category of the first such row, the
    // lowest price among them (display only). A row the writer is certain to refuse does not count: a new product with no
    // Rate, or a SKU / barcode an earlier row of the file already claimed.
    const claimed = new Set<string>();
    for (const r of rows) {
      const d = plan.decisions.get(r.index)!;
      const keys = [
        ...(r.sku ? [`sku:${r.sku.toLowerCase()}`] : []),
        ...(r.barcode ? [`barcode:${r.barcode.toLowerCase()}`] : []),
      ];
      const repeats = keys.some((k) => claimed.has(k));
      for (const k of keys) claimed.add(k);
      if (d.skip !== undefined || d.target.state !== "new") continue;
      const cell = r.values.pricePerUnit;
      if (repeats || (!d.existing && typeof cell !== "number")) continue;
      const nf = plan.newFamilies.get(d.target.key) ?? {
        name: d.target.name,
        category: null,
        price: null,
      };
      const cat = (r.values.category as string | undefined) ?? d.existing?.category ?? null;
      if (nf.category === null && typeof cat === "string" && cat.trim() !== "") {
        nf.category = cat.trim();
      }
      const price =
        typeof cell === "number" ? cell : d.existing ? Number(d.existing.pricePerUnit) : null;
      if (price !== null && Number.isFinite(price) && (nf.price === null || price < nf.price)) {
        nf.price = price;
      }
      plan.newFamilies.set(d.target.key, nf);
    }
    // a new family whose rows were all refused above still needs its entry (its name): the first accepted decision
    for (const r of rows) {
      const d = plan.decisions.get(r.index)!;
      if (d.skip !== undefined || d.target.state !== "new" || plan.newFamilies.has(d.target.key)) {
        continue;
      }
      plan.newFamilies.set(d.target.key, { name: d.target.name, category: null, price: null });
    }
    return plan;
  }

  /** Per-plan lookups of the regulated pair, so a 2,500-row file asks each question once. */
  private classCache() {
    const parents = new Map<
      string,
      Promise<Pick<Product, "isTobacco" | "trackedCategoryId"> | null>
    >();
    const names = new Map<string, Promise<string | null>>();
    let tobacco: Promise<string | null> | undefined;
    const db = this.prisma.forTenant();
    return {
      parent: (id: string) => {
        let hit = parents.get(id);
        if (!hit) {
          hit = db.product.findFirst({
            where: { id },
            select: { isTobacco: true, trackedCategoryId: true },
          });
          parents.set(id, hit);
        }
        return hit;
      },
      categoryName: (id: string) => {
        let hit = names.get(id);
        if (!hit) {
          hit = db.trackedCategory
            .findFirst({ where: { id }, select: { name: true } })
            .then((c) => c?.name ?? null);
          names.set(id, hit);
        }
        return hit;
      },
      /** The tenant's Tobacco type, or null when create() would have to seed it. */
      tobaccoId: () => {
        tobacco ??= db.trackedCategory
          .findFirst({
            where: { name: { equals: TOBACCO_CATEGORY_NAME, mode: "insensitive" } },
            select: { id: true },
          })
          .then((c) => c?.id ?? null);
        return tobacco;
      },
    };
  }

  /** An existing product keeps its own pair; a Tobacco=Yes cell files it in the Tobacco type (update() does the same). */
  private async existingClass(
    r: FamilyRowInput,
    existing: Product,
    cache: ReturnType<ProductFamilyImportService["classCache"]>,
  ): Promise<RegClass> {
    const cell = r.values.isTobacco;
    if (cell === true && !existing.trackedCategoryId) {
      return { isTobacco: true, tracked: (await cache.tobaccoId()) ?? NEW_TOBACCO_TYPE };
    }
    return {
      isTobacco: typeof cell === "boolean" ? cell : !!existing.isTobacco,
      tracked: existing.trackedCategoryId ?? null,
    };
  }

  /**
   * The pair ProductsService.create() will give a NEW variant under `target` (products.service.ts, "Compliance-pack
   * sync"): a parent with a Tobacco-type / tracked category passes it on (isTobacco follows that category); else a
   * Tobacco=Yes cell files the row in the Tobacco type; else the cell, else the parent's flag, with no type.
   */
  private async newVariantClass(
    r: FamilyRowInput,
    target: FamilyTarget,
    cache: ReturnType<ProductFamilyImportService["classCache"]>,
  ): Promise<RegClass> {
    const cell = r.values.isTobacco;
    const parent = target.id ? await cache.parent(target.id) : null;
    if (parent?.trackedCategoryId) {
      return {
        isTobacco: isTobaccoCategoryName(await cache.categoryName(parent.trackedCategoryId)),
        tracked: parent.trackedCategoryId,
      };
    }
    if (cell === true)
      return { isTobacco: true, tracked: (await cache.tobaccoId()) ?? NEW_TOBACCO_TYPE };
    return { isTobacco: typeof cell === "boolean" ? cell : !!parent?.isTobacco, tracked: null };
  }

  private async decide(
    r: FamilyRowInput,
    tenantId: string,
    resolveFamily: (name: string) => Promise<FamilyResolution>,
    parentName: (id: string) => Promise<string>,
  ): Promise<FamilyDecision> {
    const db = this.prisma.forTenant().product;
    let existing: Product | null = null;
    let matchedBy: ImportFamilyMatchKey | null = null;
    // The stable keys only: id, then SKU, then barcode. A name never regroups (bare labels collide globally).
    if (r.id) {
      existing = await db.findFirst({ where: { id: r.id } });
      if (!existing) {
        return {
          skip: "That Product ID isn't in this business. Check the Product ID column, or use the SKU.",
        };
      }
      matchedBy = "id";
    } else {
      if (r.sku) {
        existing = await db.findFirst({ where: { sku: r.sku } });
        if (existing) matchedBy = "sku";
      }
      if (!existing && r.barcode) {
        existing = await db.findFirst({ where: { barcode: r.barcode } });
        if (existing) {
          if (r.sku && existing.sku && existing.sku !== r.sku) {
            return {
              skip: "SKU differs from the product matched by barcode; change SKUs in the product editor",
            };
          }
          matchedBy = "barcode";
        }
      }
    }
    if (!existing && r.nameCell) {
      // a complete name in a family is no reason: only the family's own check judges it, as when it was stored short
      const byName = await db.findMany({
        where: {
          name: { equals: r.nameCell, mode: "insensitive" },
          OR: [{ parentProductId: null }, { nameIsWhole: false }],
        },
        take: 1,
      });
      if (byName.length > 0) return { skip: IMPORT_FAMILY_NAME_ONLY_REASON };
    }
    if (existing?.kind === "FAMILY") {
      return { skip: `${existing.name} is a family, not a product, so it can't be grouped.` };
    }
    if (existing?.kind === "RECIPE") {
      return { skip: `${existing.name} is a recipe, so it can't be grouped into a family.` };
    }

    const fam = await resolveFamily(r.family);
    if ("skip" in fam) return { skip: fam.skip };
    const target = fam.target;
    if ((!target.id || target.reactivate) && existing) {
      // a NEW (or not yet reactivated) family has no usable row to ask assertValidParent about, but the rule on the
      // product itself still applies
      const kids = await db.count({ where: { parentProductId: existing.id } });
      if (kids > 0) return { skip: HAS_VARIANTS_MESSAGE };
    }
    if (target.id && !target.reactivate && existing) {
      // The writer's own parent rules, asked read-only so the preview agrees with the apply.
      const parentDb: ParentDb = {
        product: {
          findFirst: (args) => db.findFirst(args as Prisma.ProductFindFirstArgs),
          count: (args) => db.count(args as Prisma.ProductCountArgs),
        },
      };
      try {
        await assertValidParent(parentDb, { tenantId, id: existing.id, parentId: target.id });
      } catch (e) {
        return {
          skip: e instanceof HttpException ? e.message : "This product can't join that family.",
        };
      }
    }

    const raw = (r.variantCell ?? r.nameCell ?? existing?.name ?? "").trim();
    if (!raw) return { skip: "Name is required" };
    const isShort = !!existing?.parentProductId && !existing.nameIsWhole;
    let label: string;
    try {
      label = bareVariantLabel(raw, target.name).trim();
      if (!r.variantCell) {
        // no cell of its own: the flavor stored beside a complete name, else what the name itself says
        const kept = existing?.nameIsWhole && sameName(raw, existing.name) && existing.variantName;
        label = kept || (label === raw ? (flavorInName(raw) ?? label) : label);
        // "Acme Cola 12oz" in "Acme Cola" is complete already, and so is "Acme Ice 15K": the rest is the flavor, or none is
        const start = (v: string) => v.toLowerCase().split(/\s+/)[0];
        if (label === raw && !isShort && raw.includes(" ") && start(raw) === start(target.name)) {
          const inFront = raw.toLowerCase().startsWith(`${target.name.toLowerCase()} `);
          const rest = inFront ? raw.slice(target.name.length).trim() : "";
          label = /^[\p{L}\p{N}]/u.test(rest) ? rest : "";
        }
      }
    } catch (e) {
      return { skip: e instanceof HttpException ? e.message : "That variant name can't be used." };
    }
    const own = label || raw;
    const violation =
      productNameViolation(
        { name: own, variantName: own },
        existing
          ? { name: existing.name, variantName: existing.variantName ?? undefined }
          : undefined,
      ) ??
      (target.state === "new" ? productNameViolation({ name: target.name }) : null) ??
      productCategoryViolation(
        r.values.category as string | undefined,
        existing ? (existing.category ?? null) : undefined,
      );
    if (violation) return { skip: violation };

    // A name cell that can't be stored, or is just the family's name, never cost a row its variant cell; it still doesn't.
    const cell =
      r.nameCell &&
      !productNameViolation({ name: r.nameCell }) &&
      !isPrefixOnly(r.nameCell, target.name) &&
      !sameName(r.nameCell, target.name)
        ? r.nameCell
        : undefined;
    const write = (name?: string) => {
      const names = variantNameWrite(existing, target.name, { name, variantName: label });
      const inside = !!existing?.parentProductId && existing.parentProductId === target.id;
      return inside ? names : enterFamily(names, target.name);
    };
    // The file's name, else the product's own, else the flavor alone, as before W-3743 (a new row: "Family - flavor").
    const short = existing
      ? { name: own, variantName: own, nameIsWhole: false }
      : variantNameWrite(null, target.name, { variantName: own });
    const choices = isShort || !existing ? [short] : [write(), short];
    if (cell && !isShort) {
      const named = existing || label ? write(cell) : null;
      choices.unshift(named ?? { name: cell, variantName: null, nameIsWhole: true });
      const { name, variantName } = choices[0];
      const is = (equals: string) => ({ equals, mode: "insensitive" as const });
      const same = { name: is(name), variantName: variantName && is(variantName) };
      const where = { ...same, parentProductId: target.id, isActive: true, nameIsWhole: true };
      if (!existing && target.id && (await db.findFirst({ where, select: { id: true } }))) {
        return {
          skip: `${name} is already in this family. Add its id, SKU or barcode to change it.`,
        };
      }
    }

    let movesFrom: string | null = null;
    if (existing?.parentProductId && existing.parentProductId !== target.id) {
      movesFrom = await parentName(existing.parentProductId);
    }
    const stock = existing && existing.currentStock != null ? Number(existing.currentStock) : null;
    const decision = (names: VariantName, next?: FamilyDecision): FamilyDecision => {
      const parentProductId = target.id ?? "new";
      const shown = productDisplayName({ ...names, parentProductId }, target.name);
      const flavor = names.variantName ?? "";
      return {
        existing,
        target,
        label: flavor,
        names,
        shown,
        regroups:
          !existing ||
          target.id === null ||
          existing.parentProductId !== target.id ||
          existing.name !== names.name ||
          (names.nameIsWhole && (existing.variantName ?? "") !== flavor),
        info: {
          matchedBy,
          name: target.name,
          state: target.state,
          variantName: flavor,
          displayName: shown,
          movesFrom,
          stock,
        },
        next,
      };
    };
    return choices.reduceRight<FamilyDecision | undefined>((n, c) => decision(c, n), undefined)!;
  }

  /** SA-823 section 2 (a)-(d): the family a name resolves to among the tenant's root products. */
  private async resolveFamily(name: string): Promise<FamilyResolution> {
    const db = this.prisma.forTenant().product;
    const roots = await db.findMany({
      where: { name: { equals: name, mode: "insensitive" }, parentProductId: null },
    });
    const active = roots.filter((p) => p.isActive);
    if (active.length === 0) {
      if (roots.length > 0) {
        // A re-run after an all-failed run: the empty family THAT import made is reused, not a dead end.
        for (const old of roots) {
          if (await this.isReusableImportFamily(old)) {
            return {
              target: {
                key: `id:${old.id}`,
                name: old.name,
                id: old.id,
                state: "existing",
                reactivate: true,
              },
            };
          }
        }
        return { skip: `${roots[0].name} is inactive. Reactivate it, or use another family name.` };
      }
      return { target: { key: `new:${name.toLowerCase()}`, name, id: null, state: "new" } };
    }
    const fam = active.find((p) => p.kind === "FAMILY") ?? active[0];
    const existingTarget = {
      key: `id:${fam.id}`,
      name: fam.name,
      id: fam.id,
      state: "existing" as const,
    };
    if (fam.kind === "FAMILY") return { target: existingTarget };
    const kids = await db.count({ where: { parentProductId: fam.id } });
    if (kids > 0) return { target: existingTarget }; // (b) a legacy parent that already has variants
    return {
      skip: `${fam.name} is a product, not a family. Rename one of them, or make ${fam.name} a family first.`,
    };
  }

  /** An INACTIVE FAMILY root with no members, no order history, that an import run created (its audit row says so). */
  private async isReusableImportFamily(old: Product): Promise<boolean> {
    if (old.kind !== "FAMILY") return false;
    const scoped = this.prisma.forTenant();
    if ((await scoped.product.count({ where: { parentProductId: old.id } })) > 0) return false;
    if ((await scoped.orderItem.count({ where: { productId: old.id } })) > 0) return false;
    const made = await this.prisma.auditLog.findFirst({
      where: {
        tenantId: this.tenant(),
        action: AUDIT_ACTIONS.IMPORT_FAMILY_CREATED,
        entityId: old.id,
      },
      select: { id: true },
    });
    return made !== null;
  }

  /** The regulated class the family's active items share; `undefined` = no items yet; `null` = a legacy mix (no constraint). */
  private async siblingClass(familyId: string): Promise<RegClass | null | undefined> {
    const sibs = await this.prisma.forTenant().product.findMany({
      where: { parentProductId: familyId, isActive: true },
      select: { isTobacco: true, trackedCategoryId: true },
    });
    if (sibs.length === 0) return undefined;
    const first = { isTobacco: !!sibs[0].isTobacco, tracked: sibs[0].trackedCategoryId ?? null };
    const uniform = sibs.every(
      (s) => !!s.isTobacco === first.isTobacco && (s.trackedCategoryId ?? null) === first.tracked,
    );
    return uniform ? first : null;
  }

  /**
   * APPLY only: the id of the family a row goes under, creating the container on the first row that needs it (name
   * lock + root-name check, then the one FAMILY creator, in one transaction), or reactivating the empty family an
   * earlier import made.
   */
  async ensureFamily(plan: FamilyPlan, target: FamilyTarget, actorId: string): Promise<string> {
    const done = plan.created.get(target.key);
    if (done) return done.id;
    if (target.id) {
      if (target.reactivate) {
        await this.families.reactivateFamilyContainer(target.id, actorId);
        plan.created.set(target.key, { id: target.id, name: target.name, assigned: 0 });
      }
      return target.id;
    }
    const nf = plan.newFamilies.get(target.key);
    if (!nf) throw new BadRequestException("This family isn't part of the plan.");
    const tenantId = this.tenant();
    const family = await this.prisma.tenantTransaction(async (tx: CatalogTx) => {
      const conflicts = await this.families.reserveFamilyName(tx, tenantId, nf.name);
      if (conflicts.length > 0) {
        throw new ConflictException(`A product named "${nf.name}" already exists`);
      }
      return this.families.createFamilyContainer(tx, {
        name: nf.name,
        category: nf.category,
        pricePerUnit: roundMoney(nf.price ?? 0).toFixed(2),
        actorId,
      });
    });
    plan.created.set(target.key, { id: family.id, name: nf.name, assigned: 0 });
    // The mark a re-run reads to know this empty family was an import's (isReusableImportFamily).
    await this.audit.log({
      tenantId,
      userId: actorId,
      action: AUDIT_ACTIONS.IMPORT_FAMILY_CREATED,
      entityType: "Product",
      entityId: family.id,
      meta: { name: nf.name },
    });
    return family.id;
  }

  /** A row was written under its family: one this run created is not empty. */
  markAssigned(plan: FamilyPlan, fam: Extract<FamilyDecision, { shown: string }>, id: string) {
    const made = plan.created.get(fam.target.key);
    if (made) made.assigned++;
    const family = { id: made?.id ?? (fam.target.id as string), name: fam.target.name };
    if (fam.existing?.parentProductId === family.id) return; // renamed in its own family
    plan.joined.push({ id, name: fam.shown, family });
  }

  /** W-4027: a press row a family, by which `undo` and `last` find the import. One that isn't written offers no Undo. */
  async recordLinks(plan: FamilyPlan, userId: string): Promise<void> {
    const made = new Set([...plan.created.values()].map((f) => f.id));
    const action = AUDIT_ACTIONS.PRODUCT_FAMILY_LINKED;
    const row = { action, entityType: "ProductLink", entityId: plan.linkId };
    for (const familyId of new Set(plan.joined.map((p) => p.family.id))) {
      const productIds = plan.joined.filter((p) => p.family.id === familyId).map((p) => p.id);
      const meta = { familyId, made: made.has(familyId), productIds };
      const tenantId = this.tenant();
      // eslint-disable-next-line no-await-in-loop
      await this.audit.log({ ...row, tenantId, userId, meta });
      const where = { ...row, tenantId, meta: { path: ["familyId"], equals: familyId } };
      // eslint-disable-next-line no-await-in-loop -- `log` never says that it failed
      const isWritten = await this.prisma.auditLog.findFirst({ where }).catch(() => null);
      if (!isWritten) plan.joined = plan.joined.filter((p) => p.family.id !== familyId);
    }
  }

  /**
   * An empty family this run created (or reactivated) is deactivated in the same run (SA-823 section 5). A cleanup that
   * fails is reported as not removed, never as deactivated.
   */
  async deactivateEmpty(
    plan: FamilyPlan,
  ): Promise<{ deactivated: { name: string }[]; cleanupFailed: { name: string }[] }> {
    const deactivated: { name: string }[] = [];
    const cleanupFailed: { name: string }[] = [];
    for (const made of plan.created.values()) {
      if (made.assigned > 0) continue;
      try {
        await this.productsService.remove(made.id);
        deactivated.push({ name: made.name });
      } catch (e) {
        this.logger.warn(`could not deactivate empty family ${made.id}: ${(e as Error).message}`);
        cleanupFailed.push({ name: made.name });
      }
    }
    return { deactivated, cleanupFailed };
  }

  /** The header block of the preview / result, derived from the final row plans (so a later skip is counted as one). */
  summarize(
    plans: Array<{
      row: number;
      action: string;
      reason?: string;
      changes?: Record<string, unknown>;
      family?: ImportFamilyRowInfo;
    }>,
    familyRows: Set<number>,
    cleanup: { deactivated: { name: string }[]; cleanupFailed: { name: string }[] },
  ): ImportFamilySummary {
    const toCreate = new Map<string, { name: string; rows: number }>();
    const skips = new Map<string, number>();
    let grouped = 0;
    let newVariants = 0;
    let moves = 0;
    for (const p of plans) {
      if (p.action === "skip") {
        if (familyRows.has(p.row) && p.reason) skips.set(p.reason, (skips.get(p.reason) ?? 0) + 1);
        continue;
      }
      if (!p.family) continue;
      if (p.family.state === "new") {
        const k = p.family.name.toLowerCase();
        const cur = toCreate.get(k) ?? { name: p.family.name, rows: 0 };
        cur.rows++;
        toCreate.set(k, cur);
      }
      if (p.action === "create") newVariants++;
      else if (p.changes && "family" in p.changes) {
        grouped++;
        if (p.family.movesFrom) moves++;
      }
    }
    return {
      familiesToCreate: [...toCreate.values()],
      grouped,
      newVariants,
      moves,
      skipsByReason: [...skips.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
      deactivated: cleanup.deactivated,
      cleanupFailed: cleanup.cleanupFailed,
    };
  }

  /** One `import.products.applied` summary row per apply of a product import (SA-823 section 4); `summary` is absent without Family columns. */
  async recordApplied(input: {
    actorId: string;
    /** W-1504 R9: the platform admin who ran the import under impersonation (AuditLog.impersonatedBy). */
    impersonatedBy?: string | null;
    fileName?: string;
    counts: Record<string, number>;
    summary?: ImportFamilySummary;
    /** false when the run crashed part-way: the counts are the ones reached so far. */
    completed?: boolean;
  }): Promise<void> {
    await this.audit.log({
      tenantId: this.tenant(),
      userId: input.actorId,
      impersonatedBy: input.impersonatedBy ?? null,
      action: AUDIT_ACTIONS.IMPORT_PRODUCTS_APPLIED,
      entityType: "Product",
      meta: {
        fileName: input.fileName ?? null,
        completed: input.completed ?? true,
        ...input.counts,
        familiesCreated: input.summary?.familiesToCreate.length ?? 0,
        grouped: input.summary?.grouped ?? 0,
        moves: input.summary?.moves ?? 0,
        familiesDeactivated: input.summary?.deactivated.length ?? 0,
        actor: input.actorId,
      },
    });
  }
}
