"use client";

import * as React from "react";
import { applyLadderChange } from "@routeflow/pricing";
import { useCreateProduct, type ApiProduct } from "@/lib/api/products";
import { AddVariantLine } from "@/components/family/AddVariantLine";
import { NameAfterSave } from "@/components/family/NameAfterSave";

/** What a variant of a product that is sold itself leaves as it was; the "Make variant of" window says it too. */
export const KEEPS_COPY = "The product keeps its name, price and stock.";

/** The "Add variant" window as it opens, and the line's starting point: the main product's own prices. */
export function newVariantForm(product: ApiProduct) {
  const price = parseFloat(String(product.pricePerUnit));
  const tier = (v: unknown) => String(parseFloat(String(v ?? price)));
  return {
    variantName: "",
    sku: "",
    unitSku: "",
    price: String(price),
    unit: product.unit,
    priceTier2: tier((product as any).priceTier2),
    priceTier3: tier((product as any).priceTier3),
    priceTier4: tier((product as any).priceTier4),
    priceTier5: tier((product as any).priceTier5),
  };
}

/** What `POST /products` gets for a new variant, from the window and from the line. */
export function newVariantBody(product: ApiProduct, form: ReturnType<typeof newVariantForm>) {
  return {
    // `name` is the flavor alone: the server composes it with the parent's name.
    name: form.variantName,
    parentProductId: product.id,
    variantName: form.variantName,
    sku: form.sku || undefined,
    unitSku: form.unitSku || undefined,
    unit: form.unit || product.unit,
    pricePerUnit: form.price || String(product.pricePerUnit),
    priceTier2: form.priceTier2 || form.price || undefined,
    priceTier3: form.priceTier3 || form.price || undefined,
    priceTier4: form.priceTier4 || form.price || undefined,
    priceTier5: form.priceTier5 || form.price || undefined,
    category: product.category || undefined,
  };
}

/** W-4040: the families' one-line add, saving as the "Add variant" window does. Key it by the product. */
export function SoldVariantLine({ product }: { product: ApiProduct }) {
  const { mutateAsync } = useCreateProduct({ localErrorToast: true });
  const open = newVariantForm(product);
  return (
    <div className="border-t border-surface-border px-5 py-3">
      <AddVariantLine
        familyId={product.id}
        main={{ pricePerUnit: open.price, unitsPerBox: product.unitsPerBox }}
        save={({ name, sku, barcode, pricePerUnit }) => {
          const price = pricePerUnit.trim();
          // The line shows no levels, so they follow a typed price by the page's one rule.
          const levels = applyLadderChange("pricePerUnit", open.price, price, open);
          const typed = { ...open, ...levels, variantName: name, sku, price };
          return mutateAsync({ ...newVariantBody(product, typed), barcode: barcode || undefined });
        }}
        under={(name) => (
          <>
            <NameAfterSave family={product.name} flavor={name} />
            <p className="text-xs text-navy/70">{KEEPS_COPY}</p>
          </>
        )}
      />
    </div>
  );
}
