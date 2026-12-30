import { BadRequestException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { PRODUCT_NAME_SEPARATOR, sameName } from "./product-display-name";

/**
 * B1: a family variant stores ONLY its own label ("Classic") in `name` / `variantName`; every read composes
 * "<Parent> - <Variant>" for display (`productDisplayName`). A client that sends the composed display name back
 * ("Acme - Classic") used to be stored verbatim, so each edit re-prefixed it ("Acme - Acme - Classic").
 *
 * THE ONE NORMALISER: every write of a variant's name / variantName goes through `bareVariantLabel` (directly, or via
 * `bareVariantNames` / `bareRowNames`); `variant-name-writers-census.spec.ts` turns a writer that does not into a red build.
 * `bareVariantLabel` is `stripParentPrefix` plus the refusal below; only a read-only comparison may call the pure function.
 *
 * Strips REPEATED leading "<parent full name> - " prefixes. Both sides are compared NFC-normalised, trimmed, with
 * internal whitespace collapsed and case-folded ("ACME  -  acme - Classic" under "Acme" -> "Classic"). Only the parent's
 * FULL name plus the separator counts, never a partial word ("Acmeberry - X" under "Acme" is untouched). The stored
 * remainder keeps its own casing. A value that is nothing but the prefix(es) is left exactly as sent; an untouched value is
 * returned as given. A WRITER never stores that value: `bareVariantLabel` refuses it (R3, below).
 */
export function stripParentPrefix(value: string, parentName: string | null | undefined): string {
  const name = parentPattern(parentName);
  if (!name) return value;
  const leading = new RegExp(`^\\s*${name}\\s+-\\s+`, "iu");
  const prefixOnly = new RegExp(`^\\s*${name}\\s+-\\s*$`, "iu");
  let bare = value.normalize("NFC");
  let stripped = false;
  for (;;) {
    const m = leading.exec(bare);
    if (!m) break;
    const rest = bare.slice(m[0].length);
    if (rest.trim().length === 0) break;
    bare = rest;
    stripped = true;
  }
  if (!stripped || prefixOnly.test(bare.trim())) return value;
  return bare.trim();
}

/** The parent's name as a regex source (tokens joined by `\s+`, metacharacters escaped), or null with no usable name. */
function parentPattern(parentName: string | null | undefined): string | null {
  const tokens = (parentName ?? "").normalize("NFC").trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  return tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
}

/**
 * R3: true when `value` is nothing but the parent's name and the separator, any number of times ("Acme - ", "ACME -",
 * "acme  -  Acme -"): there is no label left to store. The bare family name with no separator is a real name and is not.
 */
export function isPrefixOnly(value: string, parentName: string | null | undefined): boolean {
  const name = parentPattern(parentName);
  if (!name) return false;
  return new RegExp(`^\\s*(?:${name}\\s*-\\s*)+$`, "iu").test(value.normalize("NFC"));
}

/**
 * The ONE write-side normaliser: the bare label to store for `value` under `parentName`. A prefix-only value is a coded
 * 400 (`VARIANT_NAME_PREFIX_ONLY`), never stored and never an empty bare name.
 */
export function bareVariantLabel(value: string, parentName: string | null | undefined): string {
  if (isPrefixOnly(value, parentName)) {
    throw new BadRequestException({
      code: API_ERROR_CODES.VARIANT_NAME_PREFIX_ONLY,
      message:
        "A variant name can't be just the product name. Type what makes it different, such as a flavor or size.",
      field: "name",
    });
  }
  return stripParentPrefix(value, parentName);
}

type NameDto = { name?: string; variantName?: string | null };
type ParentLookup = {
  product: {
    findFirst: (args: { where: { id: string }; select: { name: true } }) => Promise<unknown>;
  };
};

/**
 * update(): rewrites `dto.name` / `dto.variantName` in place to their bare labels when the product's effective
 * parent is `parentId`. One tenant-scoped read of the parent's name, and only when a name field is present (or the
 * product is `joining`) and it has a parent; a standalone product (or an unreadable / foreign parent) is left untouched.
 * Answers the family's name when it was read.
 */
export async function bareVariantNames(
  db: ParentLookup,
  dto: NameDto,
  parentId: string | null | undefined,
  joining = false,
): Promise<string | null> {
  if (!parentId || (!joining && dto.name === undefined && dto.variantName == null)) return null;
  const parent = (await db.product.findFirst({
    where: { id: parentId },
    select: { name: true },
  })) as {
    name: string;
  } | null;
  if (!parent) return null;
  // both judged before either is written back, so a refusal leaves the dto as sent
  const name = typeof dto.name === "string" ? bareVariantLabel(dto.name, parent.name) : undefined;
  const variantName =
    typeof dto.variantName === "string"
      ? bareVariantLabel(dto.variantName, parent.name)
      : undefined;
  if (name !== undefined) dto.name = name;
  if (variantName !== undefined) dto.variantName = variantName;
  return parent.name ?? null;
}

/** What a product stores about its name. `nameIsWhole` is decided here, never read from a request. */
export interface VariantName {
  name: string;
  variantName: string | null;
  nameIsWhole: boolean;
}

/** The part of `name` before `flavor` when the name ends with it as whole words, else null. */
function beforeFlavor(name: string, flavor: string | null): string | null {
  const words = parentPattern(flavor);
  const m = words && new RegExp(`^(|.*[^\\p{L}\\p{N}])${words}\\s*$`, "isu").exec(name);
  return m ? m[1] : null;
}

/**
 * W-3743, THE ONE RULE for the name of a product in a family: a complete name stays complete, the flavor sits beside it.
 * `stored` is null for a new product; `family` is the name of the family it is in after the write; `sent` is what the
 * client sent, as sent. The callers have already refused a name that is only the family's (`bareVariantLabel`).
 * A sent name that is just the flavor is what every older client sends as "name": it never replaces a complete name.
 */
export function variantNameWrite(
  stored: (VariantName & { parentProductId: string | null }) | null,
  family: string | null,
  sent: NameDto,
): VariantName {
  const bare = (v: string) => stripParentPrefix(v, family);
  /** A typed name as it is, but for a family name repeated in front of itself (B1). */
  const typed = (v: string) => (bare(v) === v ? v : `${family}${PRODUCT_NAME_SEPARATOR}${bare(v)}`);
  const sentFlavor = sent.variantName?.trim() ? bare(sent.variantName) : undefined;
  /** Older clients send the flavor in both fields; it may be pasted with the family's name in front. */
  const isLabel = (name: string, flavor: string | null) =>
    sameName(name, flavor) || (!!sentFlavor && sameName(name, sent.variantName));
  if (!stored) {
    const flavor = sentFlavor ?? bare(sent.name ?? "");
    if (sent.name !== undefined && !sameName(bare(sent.name), flavor)) {
      return { name: typed(sent.name), variantName: flavor, nameIsWhole: true };
    }
    return family
      ? {
          name: `${family}${PRODUCT_NAME_SEPARATOR}${flavor}`,
          variantName: flavor,
          nameIsWhole: true,
        }
      : { name: flavor, variantName: flavor, nameIsWhole: false };
  }
  // An old short row: as before W-3743, a sent name goes in both fields and a flavor alone leaves the name.
  if (stored.parentProductId && !stored.nameIsWhole) {
    const label = sent.name === undefined ? undefined : bare(sent.name);
    const flavor = sent.variantName === null ? null : (sentFlavor ?? stored.variantName);
    return { name: label ?? stored.name, variantName: label ?? flavor, nameIsWhole: false };
  }
  if (!stored.parentProductId) {
    // Joining a family. A name sent alone that the stored name ends with is the flavor; beside a blank flavor it isn't.
    const alone =
      sent.variantName?.trim() !== "" &&
      sent.name !== undefined &&
      beforeFlavor(stored.name, bare(sent.name)) !== null;
    const flavor =
      sentFlavor ?? (alone && sent.name !== undefined ? bare(sent.name) : stored.variantName);
    // older clients link with "<family> - <flavor>" as the name: that is the flavor too, not a rename
    const isRename = sent.name !== undefined && !isLabel(bare(sent.name), flavor);
    const name = isRename ? typed(sent.name as string) : stored.name;
    return flavor && sameName(name, flavor)
      ? { name: flavor, variantName: flavor, nameIsWhole: false }
      : { name, variantName: flavor, nameIsWhole: true };
  }
  // A row without a flavor shows its name in the family's flavor cell: that cell sent back is no flavor.
  const echo = stored.variantName === null && sameName(sent.variantName, stored.name);
  const flavor = sent.variantName === null || echo ? null : (sentFlavor ?? stored.variantName);
  const flavorMoved = flavor !== stored.variantName;
  const before = beforeFlavor(stored.name, stored.variantName);
  if (
    sent.name === undefined ||
    sent.name === stored.name ||
    isLabel(sent.name, flavor) ||
    sameName(sent.name, stored.variantName)
  ) {
    const follows = flavorMoved && flavor && before !== null;
    return {
      name: follows ? `${before}${flavor}` : stored.name,
      variantName: flavor,
      nameIsWhole: true,
    };
  }
  // A complete name was typed: when only its ending changed, the flavor follows.
  const name = typed(sent.name);
  const ending =
    !flavorMoved && before && name.toLowerCase().startsWith(before.toLowerCase())
      ? name.slice(before.length).trim()
      : "";
  return { name, variantName: ending || flavor, nameIsWhole: true };
}

/**
 * W-3743: a product that enters a family settles its own name, once. "<family> - X" that doesn't say its flavor would
 * show one thing and store another, so the flavor takes X's place; any other name stays as it is.
 */
export function enterFamily(names: VariantName, family: string | null): VariantName {
  const label = stripParentPrefix(names.name, family);
  const flavor = parentPattern(names.variantName);
  if (!names.nameIsWhole || !flavor || label === names.name) return names;
  const says = new RegExp(`(^|[^\\p{L}\\p{N}])${flavor}($|[^\\p{L}\\p{N}])`, "iu").test(label);
  return says
    ? names
    : { ...names, name: `${family}${PRODUCT_NAME_SEPARATOR}${names.variantName}` };
}

/**
 * Writers that hold a batch of rows and already know the parent's name (family create / add / rename, a grid):
 * rewrites each row's `name` in place to its bare label.
 */
export function bareRowNames(
  rows: Array<{ name?: string }>,
  parentName: string | null | undefined,
): void {
  const bare = rows.map((row) =>
    typeof row.name === "string" ? bareVariantLabel(row.name, parentName) : undefined,
  );
  rows.forEach((row, i) => {
    if (bare[i] !== undefined) row.name = bare[i];
  });
}
