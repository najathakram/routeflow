import { BadRequestException } from "@nestjs/common";
import {
  enterFamily,
  followFamily,
  isPrefixOnly,
  stripParentPrefix,
  variantNameSave,
  variantNameWrite,
  type NameDto,
  type VariantName,
} from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";

/** The rule itself is shared with the web (`packages/pricing/src/product-variant-name.ts`); the api's callers take it from here. */
export {
  enterFamily,
  followFamily,
  isPrefixOnly,
  stripParentPrefix,
  variantNameSave,
  variantNameWrite,
  type VariantName,
};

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
