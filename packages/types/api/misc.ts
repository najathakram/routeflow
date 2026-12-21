// ─── Misc: margin config, cost history, sale drafts, estimates (wave E / imp-10b) ─

import type { EstimateStatus, PriceType } from "./enums";

export interface MarginConfig {
  /** FIFO is retired (SA-804 (1)): a stored FIFO reads as WEIGHTED_AVERAGE. */
  costingMethod: "WEIGHTED_AVERAGE" | "LAST_COST";
  /** Default minimum margin as a fraction (0.15 = 15%). */
  defaultMarginFloor: number;
  /** Per-category floor overrides, keyed by Product.category. */
  categoryFloors: Record<string, number>;
}

export interface CostHistoryEntry {
  date: string;
  unitCost: number;
  avgCostAfter: number | null;
  /** StockMovement type — PURCHASE, COST_BASIS, etc. */
  type: string;
}

export interface SaleDraft {
  id: string;
  kind: "ORDER" | "INVOICE" | "PURCHASE_ORDER";
  customerId?: string | null;
  customerName?: string | null;
  title?: string | null;
  payload: Record<string, unknown>;
  device?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SaveDraftInput = Partial<
  Pick<SaleDraft, "kind" | "customerId" | "customerName" | "title" | "payload" | "device">
> & {
  /**
   * PATCH only (SA-817 A): the `updatedAt` this client last saw for the draft. A different current value is a 409
   * `DRAFT_CHANGED` (another device wrote since). Omitted = last write wins, as before (older clients).
   */
  expectedUpdatedAt?: string;
};

/**
 * ⚠️ Drift fixed here (Wave E / imp-10b, L-072, sibling-sweep find): both apps
 * hand-typed a phantom `"EXPIRED"` value on `EstimateStatus` that the Prisma
 * schema has never had (`DRAFT|SENT|ACCEPTED|DECLINED|CONVERTED`) — an unreachable
 * branch, since the API can never return it. `status` now derives from the
 * shared, schema-pinned union.
 */
export interface EstimateItem {
  id: string;
  productId?: string;
  product?: { id: string; name: string; unit?: string };
  description: string;
  qty: number;
  unitPrice: number;
  subtotal?: number;
  total?: number;
  /** PROMO is never written on a quote. */
  priceType?: Exclude<PriceType, "PROMO">;
  originalPrice?: number;
  boxes?: number;
  pieces?: number;
  /** The box size the line was quoted at (null = not boxed). */
  unitsPerBox?: number | null;
  /** units_v1 SEAM (B1387): the line's own selling unit ("Case"). Estimates write none yet. */
  unitLabel?: string | null;
}

export interface Estimate {
  id: string;
  estimateNumber: string;
  customerId: string;
  customer?: {
    id: string;
    businessName: string;
    contactName?: string;
    address?: string;
    /** The address on file (the estimate read returns it, W-2474). */
    email?: string | null;
  };
  status: EstimateStatus;
  /** 1 until a sent quote goes back to draft; +1 at each revert (SA-1263). Shown as "Rev n" past 1. */
  revision?: number;
  /** Operator-picked issue date (F27); null on legacy rows — fall back to createdAt. */
  issueDate?: string | null;
  expiresAt?: string;
  subtotal: number;
  taxAmount?: number;
  discount?: number;
  total: number;
  notes?: string;
  terms?: string;
  /** The invoice a CONVERTED estimate produced. */
  invoiceId?: string | null;
  items: EstimateItem[];
  createdAt: string;
  updatedAt: string;
}

// ─── Per-product demand series (GET /analytics/demand/:productId) ───────────────

export type DemandRange = "30d" | "6m" | "1y" | "5y";
export type DemandGranularity = "day" | "week" | "month";

export interface DemandBucket {
  /** Bucket START as a bare "YYYY-MM-DD". Never parse with `new Date()` — a date-only
   *  string parses as UTC midnight and renders as the previous day west of UTC. */
  date: string;
  /** Base units (pieces) invoiced in this bucket. 0 when nothing sold. */
  units: number;
  /** Net invoiced sales in this bucket (line subtotals, pre-tax). */
  revenue: number;
}

/**
 * One bar of the analytics revenue trend (SA-859). `revenue` is accrual NET sales: sales tax excluded, credit notes and
 * external refunds subtracted, written-off invoices included (the Bookkeeping basis). The three terms ride along.
 */
export interface RevenuePeriod {
  period: string;
  revenue: number;
  gross?: number;
  creditNotes?: number;
  externalRefunds?: number;
}

export interface ProductDemand {
  productId: string;
  range: DemandRange;
  /** Server-authoritative, so axis labels can never disagree with the bucketing. */
  granularity: DemandGranularity;
  from: string;
  to: string;
  /** EVERY bucket in the window, zero-filled, oldest → newest. */
  buckets: DemandBucket[];
  totals: { units: number; revenue: number };
  /** False ⇒ never invoiced at any date — "never sold", not "zero this window". */
  hasAnySales: boolean;
  firstSaleAt: string | null;
  lastSaleAt: string | null;
}
