"use client";

import * as React from "react";
import { Button, Card } from "@routeflow/ui/web";
import { pricedPerLabel } from "@routeflow/pricing";
import { useCustomer } from "@/lib/api/customers";
import { useProduct } from "@/lib/api/products";
import { displayEmail, fmt } from "@/lib/formatting";
import { usePageTitle } from "@/lib/page-title-context";
import { formatStockQty } from "@/lib/product-count";
import { displayProductName } from "@/lib/product-display";
import { LimitedSpinner } from "./StaffAccessPages";

export function NotFound({ what, back }: { what: string; back: string }) {
  return (
    <div className="flex flex-col items-center gap-4 p-12 text-center">
      <p className="text-base font-medium text-navy">{what} not found.</p>
      <Button variant="secondary" href={back} className="min-h-11">
        Back
      </Button>
    </div>
  );
}

type FactRow = [label: string, value: React.ReactNode];

/** A record's facts. An absent one has no row. */
export function Facts({ facts }: { facts: FactRow[] }) {
  return (
    <dl className="grid gap-4 text-sm sm:grid-cols-3">
      {facts.map(
        ([label, value]) =>
          value && (
            <div key={label}>
              <dt className="text-xs text-navy/70">{label}</dt>
              <dd className="break-words whitespace-pre-line text-navy">{value}</dd>
            </div>
          ),
      )}
    </dl>
  );
}

/** One record to look at: its name and the facts it has. */
function Record({
  name,
  facts,
  children,
}: {
  name: string;
  facts: FactRow[];
  children?: React.ReactNode;
}) {
  const { setTitle } = usePageTitle();
  React.useEffect(() => setTitle(name, { pageHasH1: true }), [setTitle, name]);
  return (
    <div className="space-y-4 p-4 sm:p-6">
      <h1 className="break-words text-2xl font-bold text-navy">{name}</h1>
      <Card>
        <Facts facts={facts} />
      </Card>
      {children}
    </div>
  );
}

export function LimitedCustomer({ id }: { id: string }) {
  const { data: c, isLoading } = useCustomer(id);
  if (isLoading) return <LimitedSpinner />;
  if (!c) return <NotFound what="Customer" back="/customers" />;
  const addresses = (c.addresses ?? []) as {
    id: string;
    line1?: string;
    line2?: string | null;
    city?: string;
    state?: string;
    zip?: string;
  }[];
  return (
    <Record
      name={c.businessName}
      facts={[
        ["Contact", c.contactName],
        ["Email", displayEmail(c.email)],
        ["Phone", [c.phone, c.mobile].filter(Boolean).join(", ")],
        [
          addresses.length > 1 ? "Addresses" : "Address",
          addresses.length > 0 &&
            addresses.map((a) => (
              <span key={a.id} className="block">
                {[a.line1, a.line2, a.city, [a.state, a.zip].filter(Boolean).join(" ")]
                  .filter(Boolean)
                  .join(", ")}
              </span>
            )),
        ],
      ]}
    >
      <Button variant="secondary" href={`/invoices?customerId=${id}`} className="min-h-11">
        Invoices of this customer
      </Button>
    </Record>
  );
}

export function LimitedProduct({ id }: { id: string }) {
  const { data: p, isLoading } = useProduct(id);
  if (isLoading) return <LimitedSpinner />;
  if (!p) return <NotFound what="Product" back="/products" />;
  return (
    <Record
      name={displayProductName(p)}
      facts={[
        ["SKU", p.sku],
        ["Barcode", p.barcode],
        ["Category", p.category],
        [
          "Price",
          p.pricePerUnit != null && `${fmt(Number(p.pricePerUnit))} / ${pricedPerLabel(p).word}`,
        ],
        ["Pieces in a box", Number(p.unitsPerBox ?? 0) > 1 && p.unitsPerBox],
        ["In stock", p.currentStock != null && formatStockQty(Number(p.currentStock))],
        ["Description", p.description],
      ]}
    />
  );
}
