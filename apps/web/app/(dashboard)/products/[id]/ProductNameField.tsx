import { nameIsBuilt, type StoredProductName } from "@/lib/name-after-save";

/** The name in edit mode: a normal field, or grey for a product whose name is built from its family. */
export function ProductNameField({
  product,
  parentId,
  builtName,
  value,
  onChange,
}: {
  product: StoredProductName;
  parentId: string | undefined;
  /** What the save makes of an old short product. */
  builtName: string;
  value: string;
  onChange: (name: string) => void;
}) {
  if (!nameIsBuilt(product, parentId))
    return (
      <input
        aria-label="Product name"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded border border-surface-border px-2 py-1 text-lg font-bold text-navy focus:outline-none focus:ring-2 focus:ring-brand-500 max-sm:min-h-11"
      />
    );
  return (
    <div>
      <p className="w-full select-none break-words rounded border border-surface-border bg-surface-raised px-2 py-1 text-lg font-bold text-navy/70">
        {builtName}
      </p>
      <p className="mt-0.5 text-xs italic text-navy/70">Name auto-composed from parent + flavor</p>
    </div>
  );
}
