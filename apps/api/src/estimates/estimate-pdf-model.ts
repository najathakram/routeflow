import { invoiceLineQtyText } from "@routeflow/pricing";
import { fmtPdfDate } from "../common/pdf-date";
import { fmtPdfMoney } from "../common/pdf-money";

/**
 * W-2474: the words and figures of the estimate PDF, built from the estimate the server stores. Layout lives in
 * `estimate-pdf-template.tsx`; nothing there adds or rounds.
 *
 * Money is formatted, never computed: a row prints the line's stored `unitPrice` and `subtotal`, the foot the stored
 * subtotal, discount, tax and total. The quantity cell is the shared `invoiceLineQtyText`, so a boxed line reads as on
 * the invoice. The tax row carries no rate, because an estimate stores none.
 */
type Num = number | string | { toString(): string };

export interface EstimatePdfSource {
  estimateNumber: string;
  revision: number | null;
  issueDate: Date | string | null;
  createdAt: Date | string;
  expiresAt: Date | string | null;
  notes: string | null;
  terms: string | null;
  subtotal: Num;
  discount: Num | null;
  taxAmount: Num | null;
  total: Num;
  customer: { businessName: string; contactName: string | null } | null;
  items: Array<{
    description: string;
    qty: Num;
    boxes: number | null;
    pieces: number | null;
    unitLabel: string | null;
    unitPrice: Num;
    subtotal: Num;
  }>;
}

export interface EstimatePdfRow {
  name: string;
  qty: string;
  unitPrice: string;
  total: string;
}

export interface EstimatePdfModel {
  title: string;
  estimateNumber: string;
  revisionLabel: string | null;
  dateLabel: string;
  validUntilLabel: string | null;
  customerLines: string[];
  notes: string | null;
  terms: string | null;
  rows: EstimatePdfRow[];
  /** Subtotal, then Discount when not zero, then Tax; the total is its own foot. */
  totals: Array<{ label: string; value: string }>;
  subtotal: string;
  total: string;
}

const num = (v: Num | null | undefined): number => {
  const n = Number(v == null ? NaN : String(v));
  return Number.isFinite(n) ? n : 0;
};
const clean = (s: string | null | undefined): string | null => (s?.trim() ? s.trim() : null);

export function buildEstimatePdfModel(est: EstimatePdfSource): EstimatePdfModel {
  const contact = clean(est.customer?.contactName);
  const discount = num(est.discount);
  const totals = [
    { label: "Subtotal", value: fmtPdfMoney(num(est.subtotal)) },
    ...(discount !== 0
      ? [{ label: "Discount", value: `-${fmtPdfMoney(Math.abs(discount))}` }]
      : []),
    { label: "Tax", value: fmtPdfMoney(num(est.taxAmount)) },
  ];
  return {
    title: `Estimate ${est.estimateNumber}`,
    estimateNumber: est.estimateNumber,
    revisionLabel: (est.revision ?? 1) > 1 ? `Rev ${est.revision}` : null,
    dateLabel: fmtPdfDate(est.issueDate ?? est.createdAt),
    validUntilLabel: est.expiresAt ? fmtPdfDate(est.expiresAt) : null,
    customerLines: [est.customer?.businessName, contact ? `Attn: ${contact}` : null].filter(
      (l): l is string => !!l,
    ),
    notes: clean(est.notes),
    terms: clean(est.terms),
    rows: est.items.map((item) => ({
      name: item.description,
      qty: invoiceLineQtyText({
        qty: num(item.qty),
        boxes: item.boxes,
        pieces: item.pieces,
        unitLabel: item.unitLabel,
      }),
      unitPrice: fmtPdfMoney(num(item.unitPrice)),
      total: fmtPdfMoney(num(item.subtotal)),
    })),
    totals,
    subtotal: fmtPdfMoney(num(est.subtotal)),
    total: fmtPdfMoney(num(est.total)),
  };
}
