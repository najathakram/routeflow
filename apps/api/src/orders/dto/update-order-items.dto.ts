import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { Transform, Type } from "class-transformer";
import { StripHtml } from "../../common/transforms/strip-html.transform";
import { AppliedCreditNoteDto } from "./create-order.dto";
import { InlineReturnLinesDto } from "../../returns/dto/capture-inline-return.dto";
import { RestrictionAckDto } from "../../selling-restrictions/dto/restriction-ack.dto";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";
import { MAX_UNIT_PRICE } from "@routeflow/pricing";
import { PaidCutChoiceDto } from "../../invoices/dto/paid-cut-choice.dto";
import { UpdateFromOrderInvoiceBlockDto } from "../../invoices/dto/update-from-order.dto";

class UpdateOrderItemDto {
  @IsOptional()
  @IsString()
  id?: string;

  @IsOptional()
  @IsString()
  productId?: string;

  /**
   * B297 row 352 — BUYER edit only (PATCH /buyer/orders/:id/items): the stored line this entry edits. It keeps
   * the rate it was sold at; an entry without it is a new line (or, for one release, the line of its product
   * when exactly one exists). An id that is not a line of this order, or is another product's, is a 400.
   * Staff edits name a line with `id`; an entry carrying this field there is refused (400), never ignored.
   */
  @IsOptional()
  @IsString()
  orderItemId?: string;

  /**
   * units_v1 (A1): sell by this unit of the product's ladder (Case, Pallet, Piece …). STAFF ONLY,
   * behind flag.units_v1; `qty` then counts the unit and boxes/pieces must be omitted (W-2841: with no
   * `qty`, a line's own stored split may be sent back: it keeps its pieces). Absent on
   * an existing unit-aware line's edit is REFUSED (never interpreted), not "keep the old unit" —
   * see unit-line-edit.ts assertUnitLabelNamed.
   */
  @IsOptional() @IsString() @MaxLength(64) unitLabel?: string | null;

  /**
   * Free-text label for an unlisted (non-catalog) line. Present on a new
   * id-less item when `productId` is omitted, or to rename an existing
   * unlisted line. Catalog items leave this unset.
   */
  @IsOptional()
  @IsString()
  @MaxLength(256)
  @StripHtml()
  name?: string;

  /**
   * - CANCEL → strike the line off (status CANCELLED, qty 0) but keep the row.
   * - DELETE → hard-remove the line entirely (only when it has not been invoiced
   *   or delivered; otherwise the service falls back to CANCEL to preserve history).
   * - UPDATE → edit qty/price/etc.
   */
  @IsOptional()
  @IsIn(["CANCEL", "DELETE", "UPDATE"])
  action?: "CANCEL" | "DELETE" | "UPDATE";

  @IsOptional()
  @IsNumber()
  @Min(1)
  qty?: number;

  /**
   * SA-1533 (s): an admin's explicit take-off of a delivered line says that nothing was delivered. PR-1a accepts the value
   * 0 only, and only on a CANCEL / DELETE entry (the cross-field rule is `assertDeliveredToShape`, a 400); PR-1c-server
   * widens the same field. Without it a take-off of a delivered line is master's removal 409.
   */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100_000)
  deliveredTo?: number;

  /**
   * W-2172 (S1): the answer on a stamped-then-cut line (qty below the delivered column, no evidence rows). `deliveredTo`
   * without a take-off is "never left us, put it back in stock" (or its undo, a raise back); `customerHas: true` is
   * "the customer has them" (one office evidence row of the delivered figure) and `false` undoes it. Both need a
   * `deliveredReason`; the cross-field rules are `assertDeliveredToShape` (a 400).
   */
  @IsOptional()
  @IsBoolean()
  customerHas?: boolean;

  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() || null : value))
  @IsString()
  @MaxLength(200)
  deliveredReason?: string;

  /**
   * SA-1546 M2: the admin's opt-in to a delivered-line correction by quantity, box split or piece count. The server alone derives the
   * corrected delivered figure (rules 2 and 3 of `correctedDeliveredFor`); the client never states it. Without the flag a
   * quantity change on a delivered line is master's lock 409. A price-only entry and a take-off (`deliveredTo: 0`) need no flag;
   * on a line that is not correctable the flag is ignored.
   */
  @IsOptional()
  @IsIn([true])
  correctDelivered?: true;

  /**
   * IF-1S PR 2: the "kept" answer for a shipped line on an invoice-led sale. The customer keeps the goods and is billed
   * less: `qty` may go below what was delivered (a take-off bills 0 and keeps the line live), `deliveredQty` never moves,
   * so booked stays `max(qty, deliveredQty)` and no stock row is written. Honoured only where the line's decision is
   * CORRECT or BILL_ONLY on an invoice-led sale; anywhere else the entry gets master's answer. Never with `correctDelivered`
   * or `deliveredTo` (the "came back" answer), never with a substitution (`assertBillOnlyShape`, a 400).
   */
  @IsOptional()
  @IsIn([true])
  billOnly?: true;

  /**
   * Box/piece split for products with `unitsPerBox > 1`. When EITHER is
   * present the server recomputes `qty` from them (boxes × unitsPerBox +
   * pieces) and uses BOX-price proration for the line subtotal — matching
   * the create-order flow. Operator/driver roles resolve it this way
   * directly; on the buyer (CUSTOMER) edit path — REG-B47 — a present
   * boxes/pieces field instead serves as a denomination SIGNAL (a folded
   * merge payload marking this line piece-denominated), server-re-split from
   * `qty` + the LIVE product `unitsPerBox`, never trusted verbatim (B13).
   */
  @IsOptional() @IsInt() @Min(0) @Max(100_000) boxes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100_000) pieces?: number;

  /** W-3965: somebody typed this price, be it the same again. Only its time is kept; it moves no figure and refuses nothing. */
  @IsOptional() @IsBoolean() priceTyped?: boolean;

  @IsOptionalNotNull()
  @IsNumber()
  @Min(0)
  @Max(MAX_UNIT_PRICE)
  unitPrice?: number;

  @IsOptional()
  @IsString()
  substituteProductId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsString()
  itemNote?: string;

  @IsOptional()
  @IsString()
  substitution?: string;

  /** Row 496: capped (as create-order.dto.ts), trimmed (a blank one is null); a formula-led value is refused in the service. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() || null : value))
  @IsString()
  @MaxLength(200)
  overrideReason?: string;
}

export class UpdateOrderItemsDto extends RestrictionAckDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => UpdateOrderItemDto)
  items: UpdateOrderItemDto[];

  /**
   * When true, the operator path treats `items` as the FULL line set: it deletes
   * existing items and recreates from the payload (the mobile "replace-all"
   * pattern). Otherwise — false OR omitted — items are merged incrementally:
   * id-less entries are appended, existing items not present are left untouched.
   *
   * F30/R10 (B198): explicit-only. The old fallback heuristic ("every item lacks
   * an id" ⇒ replace) is gone — it wiped an order on any id-less "just add these"
   * PATCH that omitted the flag, which is exactly the mobile per-scan shape. A
   * caller that wants a wholesale replace must now say `replaceAll: true` out loud.
   */
  @IsOptional()
  @IsBoolean()
  replaceAll?: boolean;

  /**
   * Row 372 (SA-735 item 2): the `revisionNumber` the client loaded the order at (GET /orders/:id). When it is
   * behind the order's latest revision the PATCH is 409 ORDER_REVISION_STALE before any write. Optional: a
   * client that omits it keeps the old last-writer behaviour.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedRevisionNumber?: number;

  /**
   * B1372 N2 (SA-1177 A2 K3): the staff editor saw the "this turns sent invoices back into drafts" confirm and went on.
   * Without it, a staff edit whose revert set holds a sent invoice is 409 ORDER_EDIT_REVERTS_SENT_INVOICE, nothing written.
   */
  @IsOptional()
  @IsBoolean()
  ackSentRevert?: boolean;

  /** W-3747, staff only: answer with the credit `inlineReturn` would get from this save (200), then roll everything back. */
  @IsOptional()
  @IsBoolean()
  previewReturn?: boolean;

  /** W-3353, staff only: credit or a wrong payment, when this save leaves an invoice paid past its new total. */
  @IsOptional()
  @ValidateNested()
  @Type(() => PaidCutChoiceDto)
  paidCut?: PaidCutChoiceDto;

  /**
   * B1659 C1b (amendments 3 and 4), STAFF only: bring the order's DRAFT invoice in step with this edit in the SAME
   * transaction (the confirm), or price the choices without saving (`dryRun: true`, answered 200 and rolled back).
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateFromOrderInvoiceBlockDto)
  invoiceUpdate?: UpdateFromOrderInvoiceBlockDto;

  /**
   * B297 row 352 — BUYER edit only: the client names every existing line with `items[].orderItemId`, so an
   * entry without one is a NEW line. Absent = a legacy client: the server falls back to the product's only
   * line when exactly one exists (one release), and 409s `ORDER_EDIT_NEEDS_LINE_IDS` when two or more could be meant.
   */
  @IsOptional()
  @IsBoolean()
  namesLines?: boolean;

  // RF-110: strip HTML to prevent stored XSS via order notes
  @IsOptional()
  @StripHtml()
  @IsString()
  orderNotes?: string;

  /** Optional flat shipping fee added to the order total (never taxed). Staff-only. */
  @IsOptionalNotNull()
  @IsNumber()
  @Min(0)
  @Max(1_000_000)
  shippingFee?: number;

  /** W-3627: the order's own discount, sent alone; 0 takes it off. Staff-only. */
  @IsOptionalNotNull()
  @IsNumber()
  @Min(0)
  @Max(1_000_000)
  discountAmount?: number;

  /** Credit notes to apply to this order's invoice(s). undefined = leave untouched;
   *  [] = remove all; otherwise the FULL desired set (server diffs). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => AppliedCreditNoteDto)
  appliedCreditNotes?: AppliedCreditNoteDto[];

  /**
   * #2094 (SA-194): a return taken inside this edit's own transaction. Customer and order are DERIVED
   * from the document; `returnKey` is the per-attempt nonce. Staff and driver only: a buyer carrying
   * it is refused before any read (OrdersService).
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => InlineReturnLinesDto)
  inlineReturn?: InlineReturnLinesDto;
}
