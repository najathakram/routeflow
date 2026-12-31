import type { InvoiceAddressSnapshot } from "@routeflow/types";

type AddressParts = { [K in keyof InvoiceAddressSnapshot]?: string | null };

/** An address as it prints: street, second line, "City, ST 78701". Empty parts leave nothing behind. */
export function addressLines(a: AddressParts | null | undefined): string[] {
  const tidy = (parts: Array<string | null | undefined>, between: string) =>
    parts
      .map((p) => p?.trim())
      .filter(Boolean)
      .join(between);
  return [
    tidy([a?.line1], ""),
    tidy([a?.line2], ""),
    tidy([a?.city, tidy([a?.state, a?.zip], " ")], ", "),
  ].filter(Boolean);
}

export const addressText = (a: AddressParts | null | undefined) => addressLines(a).join(", ");
