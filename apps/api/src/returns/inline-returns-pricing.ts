/**
 * Returns Inside Order Creation — PR-1b: pure quote/pricing engine.
 *
 * Matches a requested return quantity against a customer's invoiced sales (the
 * "matching set" — §3.1 of local-assets/handoff/2026-09-15/order-returns/design.md),
 * allocates it across candidate invoice lines newest-first, and prices each resulting
 * chunk per §3.2. Pure: every DB read (candidate invoice lines, prior-returned pieces,
 * tax-exemption, tier/CustomerPrice resolution) is the CALLER's job — this file only
 * does arithmetic, so the 8 §3.5 literal oracles can pin it without a database.
 *
 * Money discipline: every returned subtotal/tax figure is rounded via {@link roundMoney}
 * from `@routeflow/pricing`; a matched chunk's price is `refundableLineShare`'s (SA-840 / SA-1091 A-1: what the
 * invoice charged, additive across slices and across the lines of an invoice) — never re-derived here.
 */
import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { ownPacksOf } from "../products/pack-history";
import {
  allocateCentsLargestRemainder,
  computeLineSubtotal,
  normalizeBoxesPieces,
  refundableInvoiceOf,
  refundableLineShare,
  roundMoney,
  scaleFrozenSplit,
  toCents,
  type RefundableInvoice,
  type StoredInvoice,
  type RefundableInvoiceLine,
  lastPaidCapSubtotal,
  type StoredInvoiceItem,
} from "@routeflow/pricing";

export type ReturnPriceSource = "SOURCE_INVOICE" | "CUSTOMER_PRICE" | "TIER" | "BASE" | "MANUAL";

/** One invoice line eligible to be matched against a return — already filtered to the
 * matching set (§3.1: REAL_INVOICE_STATUSES ∪ non-VOID DRAFT of DELIVERED/PARTIALLY_DELIVERED
 * orders, issueDate within the sold window) and sorted NEWEST invoice first by the caller. */
export interface CandidateInvoiceLine {
  sourceOrderId: string;
  sourceInvoiceItemId: string;
  sourceOrderItemId: string | null;
  productId: string;
  /** W-3008: when the order line was written (the invoice line's own date when it has none), to tell the older size. */
  soldAt?: Date;
  /** InvoiceItem.qty — the line's own axis (pieces for a box-split line, selling units
   * otherwise). Used ONLY as the proration axis inside `priceMatchedChunk` — never for
   * pooling/capping (a selling-unit line's `qty` is boxes, not pieces). */
  qty: number;
  /** This line's true piece count — `boxes != null ? qty : qty * (unitsPerBox || 1)`, computed
   * once by the caller. The ONLY field allocation/pooling caps against; mixing it up with `qty`
   * (a selling-unit line's own axis) under-caps a boxed return by a factor of unitsPerBox. */
  piecesQty: number;
  unitPrice: number;
  subtotal: number;
  /** Non-null on a box-split line; null on a "selling-unit" line (§3.2's axis rule). */
  boxes: number | null;
  pieces: number | null;
  unitsPerBox: number | null;
  /** B786 (SA plan-w1475 ruling 12-02): true when no pack resolves for this box-unaware line (no stored pack, no own split, no
   * order-line pack) while the product is packed above 1 TODAY. The quote refuses with INLINE_RETURN_PACK_UNKNOWN rather
   * than count the sale at the live pack. Absent on every line whose pack resolved, and on a loose product. */
  packUnknown?: boolean;
  /** W-3068: its row holds a size, and that is one: singles, whatever pack the row was billed in. */
  billedSingly?: boolean;
  /** InvoiceItem.promoFreeUnits — whole free SELLING units, already in the line's own axis. */
  promoFreeUnits: number | null;
  /** InvoiceItem.taxRate snapshot — NEVER the tenant's current rate (oracle: rate change). */
  taxRate: number;
  /** Per-line excise/category-tax snapshot, pro-rated and capped by the caller-supplied ledger cap. */
  categoryTax: number | null;
  invoiceSubtotal: number;
  invoiceDiscount: number;
  /** sourceInvoice.taxAmount — 0 means the invoice charged no tax at all (m-7 guard). */
  invoiceTaxAmount: number;
  /** B905: PIECES of THIS line already credited by earlier live INLINE returns (their `ReturnItem.sourceInvoiceItemId` = this
   * line). The chunk is priced as credit(prior + now) - credit(prior), so the slices of a line sum to its billed amount
   * exactly. Absent / 0 = a first slice. STANDARD returns carry no line link, so they never count here. */
  priorPieces?: number;
  /** W-3008: the pieces live returns of BOTH doors took off this line's order line (a Create Return names it, too). */
  returnedPieces?: number;
  /** W-3008: the pieces the order-wide count (`loadOrderPool`, the save's own) has credited on this line, memos included. */
  creditedPieces?: number;
  /** SA-1091 A-1: the WHOLE invoice as stored (every line in row order, the NSF fee line flagged), so a slice is priced as what
   * the invoice CHARGED (`refundableLineShare`), never re-derived from this one line. The quote reads and sets it. */
  invoice?: RefundableInvoice;
  /** SA-1091 A-1: the net / tax / levy earlier live INLINE returns already took on THIS line (the amounts that go with `priorPieces`). */
  priorAmounts?: TakenAmounts;
  /** SA-1091 A-1: the same, summed over EVERY line of the invoice and this request so far. ONE object shared by the invoice's lines,
   * so a slice also stops at what is left of each charge across the invoice (returns stored at an older price are not repriced). */
  invoiceTaken?: TakenAmounts;
}

/** Net (after the discount share), regular tax and category tax already taken from an invoice line or an invoice. */
export interface TakenAmounts {
  net: number;
  tax: number;
  categoryTax: number;
}

/** A caller-resolved "how much of (sourceOrderId, productId) is still uncredited" map —
 * sold pieces (from the matching-set invoice lines) minus `returnedPiecesByProduct` (PR-1a). */
export interface RemainingSupply {
  sourceOrderId: string;
  productId: string;
  remainingPieces: number;
}

export interface UnreferencedPriceContext {
  /** getTierPrice(product, tier) or a CustomerPrice override, resolved by the caller — the
   * canonical SELLING-UNIT price (one BOX when unitsPerBox > 1, matching @routeflow/pricing's
   * own convention), never a per-piece price. */
  unitPrice: number;
  /** W-1316: SOURCE_INVOICE only when the last paid price capped a sold-before chunk. */
  source: Extract<ReturnPriceSource, "SOURCE_INVOICE" | "CUSTOMER_PRICE" | "TIER" | "BASE">;
  /** SA-1244 A2: the most this chunk may credit, the product's pooled price on the newest invoice that carries it
   * (`lastPaidCapSubtotal` for the chunk's pieces); when it binds the chunk is SOURCE_INVOICE. `null`/absent = no cap. */
  capSubtotal?: number | null;
  /** The product's box size, so a boxed product's SELLING-UNIT price is priced against whole
   * boxes (+ prorated loose pieces), never `unitPrice * chunkPieces` directly — that would
   * over-credit a boxed product by a factor of unitsPerBox (CLAUDE.md money discipline). */
  unitsPerBox?: number | null;
}

/** #2695 (SA-557): a staff member's per-line CREDIT price, LOWER-ONLY — see {@link applyCreditOverride}. */
export interface CreditOverride {
  /** A typed box/piece price — same SELLING-UNIT convention as `UnreferencedPriceContext`. */
  unitPrice: number;
  /** Trimmed, 1..200 chars — validated by the caller. */
  reason: string;
  /** `user.sub` of the OPERATOR/TENANT_ADMIN who typed it. */
  overriddenBy: string;
}

/** What priced the chunk an override REPLACES: the pack its default was priced against (so the
 * override is compared per the same selling unit) and its tax basis — a matched chunk's
 * `InvoiceItem.taxRate` snapshot (exempt when the invoice charged no tax), an unreferenced
 * chunk's quote rate. Never the tenant's current rate for a matched chunk. */
export interface ReplacedChunkBasis {
  unitsPerBox: number | null;
  taxRate: number;
  taxExempt: boolean;
}

/** An override within this of the default per-selling-unit price is the default itself. */
export const CREDIT_OVERRIDE_EQUAL_TOLERANCE = 0.005;

export type CreditOverrideResult =
  { overCap: false; chunk: PricedChunk } | { overCap: true; defaultUnitPrice: number };

/** Prices `chunkPieces` at a SELLING-UNIT rate (one box when `unitsPerBox > 1`, else one piece)
 * via the canonical `computeLineSubtotal` — never `unitPrice * chunkPieces` directly, which
 * would over-credit a boxed product by a factor of unitsPerBox. */
function priceSellingUnitChunk(
  unitPrice: number,
  chunkPieces: number,
  unitsPerBox?: number | null,
): number {
  const normalized = normalizeBoxesPieces({ qty: chunkPieces, unitsPerBox });
  return computeLineSubtotal({
    unitPrice,
    qty: normalized.qty,
    boxes: normalized.boxes,
    pieces: normalized.pieces,
    unitsPerBox,
  });
}

export interface PricedChunk {
  sourceOrderId: string | null;
  sourceInvoiceItemId: string | null;
  sourceOrderItemId: string | null;
  productId: string;
  /** Pieces this chunk covers. */
  pieces: number;
  subtotal: number;
  taxAmount: number;
  categoryTax: number;
  priceSource: ReturnPriceSource;
  /** Display-only per-piece rate implied by this chunk (null when pieces is 0). */
  unitPrice: number | null;
  originalPrice?: number | null;
  overrideReason?: string | null;
  overriddenBy?: string | null;
  /** B961 / SA-071c: an over-return chunk of a product WITH prior sales on this customer's candidate invoices (all returned or
   * credited): "already returned or credited". Absent otherwise (a never-invoiced product stays "not on any invoice"). */
  alreadyReturned?: boolean;
  /** SA-1060 PR-2: this customer has no live invoice line of the product in their whole history, so the goods did not come from
   * us. Such a chunk carries no sales tax and is never restocked; the quote sets it, the capture reads it, the client never
   * sends it. False on every matched and every sold-before chunk. */
  neverSold: boolean;
  /** F8 (owner R3 = A): pieces that left on the source sale but were never billed. Credited 0.00, restocked, and frozen on
   * `ReturnItem.neverBilledQty` at capture. Set only by the quote engine; absent on every other chunk. */
  neverBilled?: boolean;
  /** W-2146 O1: a never-billed chunk that is units handed over above the ordered qty (the screen says "extra delivery"). */
  overDelivery?: boolean;
  /** B1660: set by `quote()` only (the Credit memo form), never by the pricer or read by the capture. The source invoice's
   * number; the pieces the source line can still be credited, from the capture's own per-line counter (null: no source
   * line); and the restock the capture would default to. */
  sourceInvoiceNumber?: string | null;
  leftToCredit?: number | null;
  restockDefault?: boolean;
}

export interface QuoteBreakdown {
  alreadyCredited?: number;
  chunks: PricedChunk[];
  subtotal: number;
  taxAmount: number;
  categoryTax: number;
  total: number;
}

/** Result of {@link resolveReturnPackFactor}. */
export interface ReturnPackFactorResult {
  /** The pack size to use, or null when none is known at all (no candidate line has one
   * and the product itself has no box size). */
  factor: number | null;
  /** Non-null (2+ distinct values, ascending) when the candidate lines DISAGREE on pack
   * size — the caller must refuse the whole item rather than guess which one applies. */
  conflictingPacks: number[] | null;
}

/**
 * SA-101(2) interim guard (B3/B765): resolves the pack (unitsPerBox) factor for one
 * return-request item from ALL of its product's candidate invoice lines, not just the
 * newest. Before this fix, the caller picked `matchingSet.find(l => l.productId ===
 * productId)?.unitsPerBox` — the newest invoice's line — and silently applied that pack
 * size even when an OLDER line (the one the operator actually saw) used a different one:
 * a product with a 12-pack line and a newer 48-unit Case line would price a return typed
 * against the 12-pack order at the Case's factor instead, a 4x mis-credit. This function
 * makes that ambiguity an explicit, reported conflict instead of a silent guess — the
 * caller throws (see `inline-returns-quote.service.ts`). The durable fix (carrying the
 * actual `sourceOrderItemId` on the wire, so the factor is never guessed at all) is a
 * later PR; this only stops the silent wrong guess.
 *
 * SA-108 precision: a pack of exactly 1 (or null) means "no packaging" (R-029) — the same
 * convention `isBoxedProduct`/`ResolveParkedRestockDto` use elsewhere (only `> 1` is a real
 * box size). A candidate line legitimately carrying `unitsPerBox: 1` must never conflict
 * with a genuinely boxed sibling at, say, 12 — it is not a competing PACK claim, it is a
 * line that was never boxed in the first place. Only distinct values `> 1` count toward a
 * conflict; a lone `1` among the candidates is simply ignored, exactly like `null`.
 */
export function resolveReturnPackFactor(
  candidatePacks: ReadonlyArray<number | null | undefined>,
  productUnitsPerBox: number | null,
): ReturnPackFactorResult {
  const distinct = [...new Set(candidatePacks.filter((p): p is number => p != null && p > 1))].sort(
    (a, b) => a - b,
  );
  if (distinct.length > 1) {
    return { factor: null, conflictingPacks: distinct };
  }
  return { factor: distinct[0] ?? productUnitsPerBox ?? null, conflictingPacks: null };
}

/** What earlier returns, and (`credits`) memos and refunds counted order-wide, left on a line. */
const leftOnLine = (l: CandidateInvoiceLine, credits: boolean) =>
  l.piecesQty -
  Math.max(0, l.priorPieces ?? 0, l.returnedPieces ?? 0, (credits && l.creditedPieces) || 0);

/**
 * W-3008: a sale can hold a product in two sizes (the pack changed between its lines). A return that names no line takes the
 * oldest line whose pieces still cover it, each at its own size and price; if none does, the oldest first, then the next.
 * A box is a box of the line it comes off (`pieces` = the whole ask), and never comes off a line sold loose.
 * Whole packs never do either, typed as pieces: 24 pieces of 4 singles and a pack of 24 are the pack.
 * Such a sale counts at its oldest line's size against the customer's other sales, so those still conflict as before.
 */
export function returnLinesBySize(
  lines: CandidateInvoiceLine[],
  remainingByKey: RemainingSupply[],
  productId: string,
  request: Omit<Parameters<typeof returnRequestPieces>[0], "unitsPerBox">,
  livePack: number | null,
): ReturnPackFactorResult & { lines: CandidateInvoiceLine[]; pieces: number } {
  const own = lines.filter((l) => l.productId === productId);
  const packsOf = (ls: CandidateInvoiceLine[]) => ls.map((l) => l.unitsPerBox);
  const sales = [...new Set(own.map((l) => l.sourceOrderId))].map((id) =>
    own.filter((l) => l.sourceOrderId === id),
  );
  const two = sales.filter((s) => resolveReturnPackFactor(packsOf(s), null).conflictingPacks);
  const ask = (unitsPerBox: number | null) => returnRequestPieces({ ...request, unitsPerBox });
  const loose = (l: CandidateInvoiceLine) => (l.unitsPerBox ?? 0) <= 1;
  const split = request.boxes != null || request.pieces != null;
  let boxes = Math.trunc(Number((split ? request.boxes : request.qty) ?? 0));
  if (!two.length) {
    const pack = resolveReturnPackFactor(packsOf(own), livePack);
    const pieces = ask(pack.factor);
    if ((split && boxes > 0) || pieces % (pack.factor || Infinity) === 0)
      own.sort((a, b) => Number(loose(a)) - Number(loose(b)));
    return { ...pack, lines: own, pieces };
  }

  const supply = remainingByKey.filter((r) => r.productId === productId);
  const left = (l: CandidateInvoiceLine) =>
    Math.min(
      supply.find((r) => r.sourceOrderId === l.sourceOrderId)?.remainingPieces ?? 0,
      leftOnLine(l, true),
    );
  const rank = (l: CandidateInvoiceLine) =>
    boxes > 0 && loose(l) ? 0 : left(l) >= ask(l.unitsPerBox) ? 2 : 1;
  for (const sale of two) sale.sort((a, b) => Number(a.soldAt) - Number(b.soldAt));
  const packs = sales.flatMap((s) => packsOf(two.includes(s) ? s.slice(0, 1) : s));
  for (const sale of two) sale.sort((a, b) => rank(b) - rank(a));
  const pack = resolveReturnPackFactor(packs, livePack);
  const ordered = sales.flat();
  let pieces = split ? Math.trunc(Number(request.pieces ?? 0)) : 0;
  for (const l of ordered) {
    if (loose(l)) continue;
    const taken = Math.min(boxes, Math.floor(left(l) / l.unitsPerBox!));
    boxes -= taken;
    pieces += taken * l.unitsPerBox!;
  }
  return { ...pack, lines: ordered, pieces: pieces + boxes * (pack.factor ?? 1) };
}

// ─── §3.1 matching / allocation ────────────────────────────────────────────────

/** Converts a return-request DTO qty (raw qty, or an explicit boxes/pieces split) into
 * pieces, the SAME rule OrderItem/InvoiceItem storage already uses — `boxes != null` (or
 * `pieces != null`) means the caller supplied an explicit split: `qty` is IGNORED entirely
 * and the piece count is `boxes * unitsPerBox + pieces`. Otherwise (a bare `qty`, no split),
 * a boxed product's `qty` means BOXES (multiplied by the unitsPerBox snapshot) and a
 * non-boxed product's `qty` is already pieces. */
export function returnRequestPieces(input: {
  qty: number;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
}): number {
  if (input.boxes != null || input.pieces != null) {
    const upb = Number(input.unitsPerBox ?? 0);
    return Math.trunc(Number(input.boxes ?? 0)) * upb + Math.trunc(Number(input.pieces ?? 0));
  }
  const upb = Number(input.unitsPerBox ?? 0);
  // B661-sweep: a box-unaware multiply — follow-up PR converts this to
  // @routeflow/pricing's regulatedUnitBasis; see no-second-legacy-line-pieces.spec.ts's allowlist.
  return upb > 1 ? Math.trunc(Number(input.qty) * upb) : Math.trunc(Number(input.qty));
}

export interface AllocatedChunk {
  /** null = the unallocated remainder (over-return), priced unreferenced. */
  line: CandidateInvoiceLine | null;
  pieces: number;
}

/**
 * Allocates `requestedPieces` of one product across its candidate lines, newest invoice
 * first (the caller's own sort order), capped per (sourceOrderId, productId) by
 * `remainingByKey`. A line only ever contributes up to its OWN remaining-supply cap for
 * its order — multiple lines from the SAME order share that one remaining figure, drained
 * in the caller's given (newest-line-first) order. Any pieces left over after every
 * candidate line is exhausted become one unallocated chunk (`line: null`) — the over-return.
 * W-3008: pieces already credited are passed over first; past all room they fall on the lines, for the save to refuse.
 */
export function allocateReturnedPieces(
  candidateLines: CandidateInvoiceLine[],
  remainingByKey: RemainingSupply[],
  productId: string,
  requestedPieces: number,
): AllocatedChunk[] {
  const remaining = new Map(
    remainingByKey
      .filter((r) => r.productId === productId)
      .map((r) => [r.sourceOrderId, r.remainingPieces] as const),
  );
  const chunks: AllocatedChunk[] = [];
  let left = Math.max(0, requestedPieces);

  for (const credits of [true, false])
    for (const line of candidateLines) {
      if (left <= 0) break;
      if (line.productId !== productId) continue;
      const cap = remaining.get(line.sourceOrderId) ?? 0;
      if (cap <= 0) continue;
      const had = chunks.find((c) => c.line === line);
      // B905: a line offers only what earlier inline returns of ITS OWN left (the supply cap is per order and product, so
      // without this a fully returned line would take the chunk and price it at $0 while a sibling line still has the goods)
      const take = Math.min(left, cap, leftOnLine(line, credits) - (had?.pieces ?? 0));
      if (take <= 0) continue;
      if (had) had.pieces += take;
      else chunks.push({ line, pieces: take });
      remaining.set(line.sourceOrderId, cap - take);
      left -= take;
    }

  // W-3008: earlier part boxes are stored to 3 decimals (0.667 of 6 is 4.002 pieces): what that leaves over is no goods
  const byPack = chunks.some((c) => (c.line?.unitsPerBox ?? 0) > 1);
  if (left > (byPack ? 0.1 : 0)) chunks.push({ line: null, pieces: left });
  return chunks;
}

// ─── §3.2 per-chunk pricing ─────────────────────────────────────────────────────

/**
 * SA-1091 A-1: the invoice a candidate line is priced against. The quote sets `invoice` (the whole invoice as stored, every
 * line in row order); a line read ALONE (a spec fixture) is a one-line invoice built from its own stored columns, so the helper
 * still does the pricing and there is no second formula.
 */
export function invoiceViewOf(line: CandidateInvoiceLine): RefundableInvoice {
  if (line.invoice) return line.invoice;
  // the rest of the invoice (its other lines, at this line's rate) is what the invoice header says is not this line
  const rest = roundMoney(line.invoiceSubtotal - line.subtotal);
  const own: RefundableInvoiceLine = {
    id: line.sourceInvoiceItemId,
    subtotal: line.subtotal,
    qty: line.qty,
    taxRate: line.taxRate,
    isNsf: false,
  };
  // a read-only view for the helper's input, not a stamp of the category-tax trio on a row (category-tax-trio-callsites.spec)
  own.categoryTaxAmount = line.categoryTax;
  return {
    taxAmount: line.invoiceTaxAmount,
    discount: line.invoiceDiscount,
    lines: [
      own,
      ...(rest > 0
        ? [{ id: "~rest", subtotal: rest, qty: 1, taxRate: line.taxRate, isNsf: false }]
        : []),
    ],
  };
}

/**
 * Case 1 — matched: priced as what the invoice CHARGED for the slice (SA-840 / SA-1091 A-1): `refundableLineShare` gives the
 * net (after the line's discount share), the regular-tax share and the category-tax (levy) share, so the lines of a whole sale
 * add up to the invoice exactly, in any order, and slices of one line add up to the line. Pack and pieces conversion stays
 * here (`inLineAxis`). The helper's refusal is refused (409), never priced at 0.
 */
export function priceMatchedChunk(
  line: CandidateInvoiceLine,
  chunkPieces: number,
  customerIsTaxExempt: boolean,
): PricedChunk {
  const boxSplit = line.boxes != null;
  const upb = Number(line.unitsPerBox ?? 0);
  const inLineAxis = (pieces: number) => (boxSplit ? pieces : upb > 1 ? pieces / upb : pieces);
  const priorPieces = Math.max(0, Number(line.priorPieces ?? 0));
  const prior = line.priorAmounts ?? { net: 0, tax: 0, categoryTax: 0 };
  const share = refundableLineShare({
    invoice: invoiceViewOf(line),
    lineId: line.sourceInvoiceItemId,
    returnedQty: inLineAxis(chunkPieces),
    prior: { qty: inLineAxis(priorPieces), ...prior },
    invoicePrior: line.invoiceTaken ?? prior,
  });
  if (share.refusal) {
    throw new ConflictException({
      code: API_ERROR_CODES.RETURN_REFUND_OVER_LINE_HEADROOM,
      message: "That return is more than the invoice line holds.",
    });
  }
  // m-7: no tax when the invoice itself charged none, or the customer is exempt — the invoice's stored tax is the only tax
  // that was charged (an exempt invoice stores 0), and an exempt customer today still gets no tax back.
  const taxExempt = line.invoiceTaxAmount === 0 || customerIsTaxExempt;
  // No levy snapshot (a non-regulated product) credits $0: the helper reads the stored levy column, this keeps the caller's
  // own "no known snapshot" reading.
  const categoryTax = line.categoryTax != null ? share.categoryTax : 0;

  return {
    sourceOrderId: line.sourceOrderId,
    sourceInvoiceItemId: line.sourceInvoiceItemId,
    sourceOrderItemId: line.sourceOrderItemId,
    productId: line.productId,
    pieces: chunkPieces,
    subtotal: share.net,
    taxAmount: taxExempt ? 0 : share.tax,
    categoryTax,
    priceSource: "SOURCE_INVOICE",
    unitPrice: chunkPieces > 0 ? roundMoney(share.net / chunkPieces) : null,
    neverSold: false,
  };
}

/** W-1316: the customer's newest live sale of a product: the row the read landed on and its invoice (every line, row order). */
export interface LastSaleItem extends StoredInvoiceItem {
  productId?: string | null;
  boxes?: number | null;
  unitsPerBox?: number | null;
  orderItem?: Parameters<typeof ownPacksOf>[1][number] | null;
}
type LastSaleBill = Omit<StoredInvoice, "items"> & { items?: readonly LastSaleItem[] | null };
export interface LastSale {
  id: string;
  /** `order`: every live invoice of the same order. */
  invoice: LastSaleBill & { order?: { invoices: readonly LastSaleBill[] } | null };
}

/**
 * SA-1244 A2: the cap on a return of `pieces` of the product, from that product's POOL on the sale's invoice: every live line
 * (qty > 0) of it, paid and $0 together, each as pieces (a box split's qty is pieces; else qty x the line's pack, else the
 * product's). The money is `lastPaidCapSubtotal` in @routeflow/pricing, never `qty * unitPrice`. `null` = no cap.
 */
export function lastPaidCapOf(
  sale: LastSale,
  productId: string,
  productUnitsPerBox: number | null,
): (pieces: number) => number | null {
  if (!sale.invoice) return () => null; // a bare row (a spec mock) has no invoice to price
  const items = sale.invoice.items ?? [];
  const ids = items.map((it, i) => it.id ?? `~${i}`);
  const lines = items.flatMap((it, i) => {
    const qty = Number(it.qty);
    if (it.productId !== productId || !(qty > 0)) return [];
    const upb = Number(it.unitsPerBox ?? productUnitsPerBox ?? 0);
    // the one pieces rule (B661: no second qty x pack multiply): a box split or a pack-less line is already pieces
    const pieces =
      it.boxes != null || !(upb > 1) ? qty : returnRequestPieces({ qty, unitsPerBox: upb });
    return [{ id: ids[i], pieces }];
  });
  const invoice = refundableInvoiceOf(sale.invoice, ids);
  return (pieces) => lastPaidCapSubtotal({ invoice, lines, pieces });
}

/** SA-1091 A-1: records a priced chunk against its invoice's shared `invoiceTaken`, so the next line priced in the same request
 * stops at what is left. A line with no shared object (a spec fixture) has nothing to record. */
export function noteChunkTaken(
  line: CandidateInvoiceLine,
  chunk: Pick<PricedChunk, "subtotal" | "taxAmount" | "categoryTax">,
): void {
  const taken = line.invoiceTaken;
  if (!taken) return;
  taken.net = roundMoney(taken.net + chunk.subtotal);
  taken.tax = roundMoney(taken.tax + chunk.taxAmount);
  taken.categoryTax = roundMoney(taken.categoryTax + chunk.categoryTax);
}

/** Cases 2/3 — unreferenced: no matched invoice line for this piece, priced off the
 * customer's current tier/CustomerPrice (case 2) or the product's base price (case 3) —
 * the caller resolves which and supplies the label via `ctx.source`.
 * SA-1060 PR-2: a `neverSold` chunk (no live sale of the product to this customer, ever) credits no sales tax, at any rate: B463's
 * rule is never to credit a tax the sale did not charge, and there was no sale. */
export function priceUnreferencedChunk(
  productId: string,
  chunkPieces: number,
  ctx: UnreferencedPriceContext,
  taxRate: number,
  customerIsTaxExempt: boolean,
  neverSold: boolean,
): PricedChunk {
  const today = priceSellingUnitChunk(ctx.unitPrice, chunkPieces, ctx.unitsPerBox);
  const capped = ctx.capSubtotal != null && ctx.capSubtotal < today;
  const subtotal = capped ? (ctx.capSubtotal as number) : today;
  const upb = Number(ctx.unitsPerBox ?? 0);
  const units = upb > 1 ? chunkPieces / upb : chunkPieces;
  const taxAmount = customerIsTaxExempt || neverSold ? 0 : roundMoney(subtotal * taxRate);
  return {
    sourceOrderId: null,
    sourceInvoiceItemId: null,
    sourceOrderItemId: null,
    productId,
    pieces: chunkPieces,
    subtotal,
    taxAmount,
    categoryTax: 0,
    priceSource: capped ? "SOURCE_INVOICE" : ctx.source,
    unitPrice: capped ? (units > 0 ? roundMoney(subtotal / units) : 0) : ctx.unitPrice,
    neverSold,
  };
}

/**
 * Case 4 — #2695 (SA-557) staff credit-price override, LOWER-ONLY, applied to a chunk the engine
 * has ALREADY priced (matched or unreferenced). The cap is that chunk's own DEFAULT per selling
 * unit (its subtotal over its selling units — a matched chunk's is the source line's NET price),
 * so there is no uncapped path:
 *  - within {@link CREDIT_OVERRIDE_EQUAL_TOLERANCE} of the default: NOT an override — the default
 *    chunk comes back untouched (no MANUAL source, nothing to audit);
 *  - above it (or a subtotal above the default's): `overCap` — the caller refuses with a 400;
 *  - below it: the pieces re-priced at the override via `computeLineSubtotal`, taxed at the
 *    REPLACED chunk's basis, the category (excise) tax and source ids CARRIED (the same goods
 *    went back; only the credit per unit changed), `originalPrice` = the default replaced.
 */
export function applyCreditOverride(
  defaultChunk: PricedChunk,
  override: CreditOverride,
  basis: ReplacedChunkBasis,
): CreditOverrideResult {
  const upb = Number(basis.unitsPerBox ?? 0);
  const sellingUnits = upb > 1 ? defaultChunk.pieces / upb : defaultChunk.pieces;
  if (!(sellingUnits > 0)) return { overCap: false, chunk: defaultChunk };
  const defaultPerUnit = defaultChunk.subtotal / sellingUnits;
  const defaultUnitPrice = roundMoney(defaultPerUnit);
  // + 1e-9: the tolerance is inclusive, and 10.005 - 10 is 0.005000000000000782 in floats.
  if (Math.abs(override.unitPrice - defaultPerUnit) <= CREDIT_OVERRIDE_EQUAL_TOLERANCE + 1e-9) {
    return { overCap: false, chunk: defaultChunk };
  }
  if (override.unitPrice > defaultPerUnit) return { overCap: true, defaultUnitPrice };
  // SA-1244 A2: never above the default subtotal, whatever a rounded per-unit figure multiplies to
  // Unreachable guard (R-42 proof): an override that gets here is at most D/u - 0.005 and computeLineSubtotal rounds once, so it is below D.
  const subtotal = Math.min(
    priceSellingUnitChunk(override.unitPrice, defaultChunk.pieces, basis.unitsPerBox),
    defaultChunk.subtotal,
  );
  return {
    overCap: false,
    chunk: {
      ...defaultChunk,
      subtotal,
      // SA-1060 PR-2: a never-sold chunk stays untaxed at the lowered price too (keyed on the chunk, not on the rate).
      // SA-1091 AC-12: and a lowered price never takes more tax than the default chunk did (a line's rate can be stale
      // against what the invoice charged, e.g. tax that is the levy alone)
      taxAmount:
        basis.taxExempt || defaultChunk.neverSold
          ? 0
          : Math.min(defaultChunk.taxAmount, roundMoney(subtotal * basis.taxRate)),
      priceSource: "MANUAL",
      unitPrice: override.unitPrice,
      originalPrice: defaultUnitPrice,
      overrideReason: override.reason,
      overriddenBy: override.overriddenBy,
    },
  };
}

/** #2695: the per-chunk entries of the `inline_return.price_override` audit row. Kept out of
 * `captureInTx`'s body: the copier contract scans that body for ReturnItem column writes, and
 * these are audit-meta keys, not columns. */
export function creditOverrideAuditItems(chunks: readonly PricedChunk[]) {
  return chunks.map((c) => ({
    productId: c.productId,
    pieces: c.pieces,
    defaultUnitPrice: c.originalPrice ?? null,
    unitPrice: c.unitPrice,
    reason: c.overrideReason ?? null,
  }));
}

// ─── §3.3 totals ────────────────────────────────────────────────────────────────

/** W-3008: only the money is over and some is left: lowers `chunks` to it, true. `gross`: tax included, in proportion; else net,
 * and the tax stays (no memo credited it), so all the credits add up to the bill. */
export function cutChunksTo(
  chunks: Array<Pick<PricedChunk, "subtotal" | "taxAmount" | "categoryTax" | "unitPrice">>,
  left: { remainingAmount: number; requestedQty?: number; remainingQty?: number },
  gross = false,
): boolean {
  if ((left.requestedQty ?? 0) > (left.remainingQty ?? 0) + 0.001) return false;
  if (!(left.remainingAmount > 0)) return false;
  const worth = chunks.map((c) => toCents(c.subtotal + (gross ? c.taxAmount + c.categoryTax : 0)));
  if (worth.reduce((a, b) => a + b, 0) <= toCents(left.remainingAmount)) return false; // it only ever lowers
  allocateCentsLargestRemainder(left.remainingAmount, worth).forEach((to, i) => {
    const c = chunks[i];
    const was = { net: c.subtotal, tax: c.taxAmount, categoryTax: c.categoryTax };
    const now = gross ? scaleFrozenSplit(was, to) : { ...was, net: to };
    if (c.unitPrice && was.net) c.unitPrice = roundMoney((c.unitPrice * now.net) / was.net);
    Object.assign(c, { subtotal: now.net, taxAmount: now.tax, categoryTax: now.categoryTax });
  });
  return true;
}

/** `CreditNote.amount = Σ subtotal + Σ taxAmount + Σ categoryTax`, each already rounded
 * per-chunk — this sums and rounds once more so the aggregate never drifts a fraction of
 * a cent off the sum of its own already-rounded parts. */
export function totalChunks(chunks: PricedChunk[]): QuoteBreakdown {
  const subtotal = roundMoney(chunks.reduce((sum, c) => sum + c.subtotal, 0));
  const taxAmount = roundMoney(chunks.reduce((sum, c) => sum + c.taxAmount, 0));
  const categoryTax = roundMoney(chunks.reduce((sum, c) => sum + c.categoryTax, 0));
  return {
    chunks,
    subtotal,
    taxAmount,
    categoryTax,
    total: roundMoney(subtotal + taxAmount + categoryTax),
  };
}

/** W-3008: the totals of `priced` over its `chunks` as `cutChunksTo` left them, and what was credited before. */
export function refit<T extends QuoteBreakdown & { productBreakdown: object }>(
  priced: T,
  chunks: PricedChunk[],
): T {
  const now = totalChunks(chunks);
  const alreadyCredited = roundMoney(priced.total - now.total);
  if (!(alreadyCredited > 0)) return priced;
  const breakdown = Object.keys(priced.productBreakdown).map((id) => [
    id,
    totalChunks(chunks.filter((c) => c.productId === id)),
  ]);
  return { ...priced, ...now, alreadyCredited, productBreakdown: Object.fromEntries(breakdown) };
}
