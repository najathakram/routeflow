import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { Transform, Type } from "class-transformer";
import { CheckStatus, PaymentMethod } from "@prisma/client";
import { MAX_ALLOCATION_ROWS } from "@routeflow/pricing";
import type { KeyedWriterOpts, PaymentKeyRefs } from "../payment-idempotency";
import type { AllocationCheck } from "../allocation-guard";
import type { HandSplitMode } from "../payment-allocation.service";
import type { PaymentRecorder } from "../payment-row-writer";
import type { PermissionPrincipal } from "../../auth/permissions/operator-permissions.service";
import { StripHtml } from "../../common/transforms/strip-html.transform";
import { RestrictionAckDto } from "../../selling-restrictions/dto/restriction-ack.dto";
import { Trim } from "../../common/transforms/trim.transform";
import { SafeTextCell } from "../../common/transforms/safe-text-cell.transform";
import { MAX_SHIPPING_CARRIER, MAX_SHIPPING_TRACKING } from "../../orders/shipment-text";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";
import { IsTaxRateFraction } from "../../common/is-tax-rate-fraction.validator";

export class CreateInvoiceItemDto {
  @IsString() description: string;
  @IsOptional() @IsUUID() productId?: string;
  /** SA-093a round 6: this line's source order line, server-validated against the invoice's own
   *  order. Round-trip it on every edit — omitting it drops the line to product-match fallback. */
  @IsOptional() @IsUUID() orderItemId?: string;
  @IsNumber() @Min(0.001) qty: number;
  @IsNumber() @Min(0) unitPrice: number;
  @IsOptionalNotNull() @IsNumber() @Min(0) discount?: number;
  /** A FRACTION (0.08875 = 8.875%). @Max(1): a percent sent by mistake is a 400, never 887.5% (R5-1, B296). */
  @IsOptionalNotNull() @IsNumber() @Min(0) @Max(1) @IsTaxRateFraction() taxRate?: number;
  /**
   * units_v1: sell this line by a unit of the product's ladder (Case, Pallet, Piece …); `qty` then
   * counts the unit (a whole number) and boxes/pieces/promoFreeUnits must be omitted. Behind
   * flag.units_v1; blank = the pack.
   */
  @IsOptional() @IsString() @MaxLength(64) unitLabel?: string | null;
  @IsOptional() @IsInt() @Min(0) boxes?: number;
  @IsOptional() @IsInt() @Min(0) pieces?: number;
  /**
   * BUY_N_GET_M snapshot: whole free SELLING units on this line (boxes for a
   * boxed line), carried from the source order line. The PATCH items path
   * delete-and-recreates every line, so a client editing a DRAFT MUST round-trip
   * it — omitting it re-prices an agreed $350 BOGO line to 12 × $35 = $420.
   * Clamped server-side to the line's own whole units − 1 (never a free line).
   */
  @IsOptional() @IsInt() @Min(0) promoFreeUnits?: number;
  /** Per-line note (buyer-visible; prints under the description on the PDF). */
  @IsOptional() @StripHtml() @IsString() @MaxLength(2000) notes?: string;
  /**
   * H3b: why a staff price moves off this customer's tier price (optional, W-2854).
   * Trimmed, then judged by `decideStaffOverride`; stored on the line with the acting user.
   */
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MaxLength(200)
  overrideReason?: string;
}

export class CreateInvoiceDto extends RestrictionAckDto {
  @IsUUID() customerId: string;
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateInvoiceItemDto)
  items: CreateInvoiceItemDto[];
  @IsOptional() @IsDateString() dueDate?: string;
  @IsOptional() @IsDateString() issueDate?: string;
  @IsOptionalNotNull() @IsNumber() @Min(0) discount?: number;
  @IsOptionalNotNull() @IsNumber() @Min(0) shippingFee?: number;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsString() terms?: string;
  @IsOptional() @IsString() referenceNumber?: string;
  @IsOptional() @IsString() subject?: string;
  /** Carrier shipment tracking — set when goods ship via a carrier, not our route. Row 507: trimmed,
   *  capped, and a formula-led value is the coded 400 TEXT_CELL_FORMULA_LEAD (same as the shipment PATCH). */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_SHIPPING_CARRIER)
  @Trim()
  @SafeTextCell()
  shippingCarrier?: string;
  @IsOptional()
  @IsString()
  @MaxLength(MAX_SHIPPING_TRACKING)
  @Trim()
  @SafeTextCell()
  shippingTrackingNumber?: string;
  /** If true, immediately send the invoice after creation (DRAFT → SENT). */
  @IsOptional() @IsBoolean() send?: boolean;
  /**
   * Structured "Net 30"-style label, distinct from `terms` above (the long-form
   * Terms & Conditions text) — conflating the two was the documented historical
   * bug. Must always agree with `dueDate`: whichever string drove the due-date
   * math is what belongs here.
   */
  @IsOptional() @IsString() @MaxLength(40) paymentTermsLabel?: string;
  /**
   * Deliberately minimal deposit schedule (Tier 1): percent of the invoice total
   * due by depositDueDate. The dollar amount is always DERIVED at read time
   * (see InvoicesService), never stored.
   */
  // C-3: absent = the default deposit applies (customer, else business); null = staff cleared it (no deposit).
  @IsOptional() @IsNumber() @Min(0.01) @Max(99.99) depositPercent?: number | null;
  @IsOptional() @IsDateString() depositDueDate?: string;
}

/** Internal options of `recordPayment` (never part of a request body). SA-824: + the key's hooks. */
export interface RecordPaymentOpts extends KeyedWriterOpts<any> {
  /** W-1503 K2a: who is recording (`recorderOf(user, surface)`). Required, no default: the caller states it. */
  by: PaymentRecorder;
  /** The split counter tender's leg group (uuidv5 of orderId:legIndex), written IN the payment's create. */
  paymentGroupId?: string;
  /** W-2963: not the first row of one split tender, so it gets no Activity line of its own. */
  laterPart?: boolean;
  /** W-2963: ties a split's Activity lines when its rows must carry no `paymentGroupId` (a counter sale's). */
  lineGroupId?: string;
}

/** What `recordStandalonePayment` returns, and hands its `opts.inTx` hook (SA-818). */
export type StandalonePaymentResult = { payments: any[]; paymentGroupId: string; excess: number };

/**
 * Who is recording a standalone payment (SA-1124 PR-1b). Required, no default: the caller states it. STAFF_ALLOCATION
 * is a person allocating money to invoices (refused with 409 ORDER_REVIEW_REQUIRED while an invoice's order has an open
 * price-drift flag). STRIPE_SETTLE is money that already moved at the processor, which must always be recorded
 * (refusing it is the B269 settlement stall); ONLY `PaymentRequestsService.settle` passes it. It lives on the internal
 * opts, never on the request DTO, so no client can claim it.
 */
export type StandalonePaymentSource = "STAFF_ALLOCATION" | "STRIPE_SETTLE";

/** Internal options of `recordStandalonePayment` (never part of a request body). SA-824: + the key's hooks. */
export interface StandalonePaymentOpts extends KeyedWriterOpts<StandalonePaymentResult> {
  source: StandalonePaymentSource;
  /** W-1503 K2a: who is recording (`recorderOf(user, surface)`). Required, no default; kept apart from `actor` below. */
  by: PaymentRecorder;
  /**
   * W-1471 A2 (SA-1549): how the allocation list is checked against the fresh balances read under the lock. Required,
   * no default, never derived from `source`. SEEN_MATCHES (the staff route): each row's `seenBalance` must equal
   * the fresh balance, or 409 ALLOCATION_BALANCE_CHANGED; a deliberate overpay against a matching figure stays [L-O2].
   * WITHIN_BALANCE (buyer card settle, buyer cash approval, whose oldest-first allocation is computed BEFORE this call,
   * outside the row locks): an amount above the fresh balance is refused with the same code (was the optional
   * `assertAllocationsWithinBalance`).
   */
  allocationCheck: AllocationCheck;
  /** The operator's user id, for the deliberate-overpayment audit row. */
  actor?: string | null;
  /**
   * W-1503 A3: set by the staff record route ONLY, never derived from `source` (the buyer cash approval is
   * STAFF_ALLOCATION too). Runs the hand-split check after A2's, and a 409 carries the fresh plan. `mode` defaults to
   * HAND_SPLIT_MODE (shadow).
   */
  handSplit?: { principal: PermissionPrincipal; mode?: HandSplitMode };
  /** W-769: told, inside the tx, of the unconfirmed rows a PAID allocation displaced (the captured settle alerts after commit). */
  onDisplaced?: (invoiceId: string, displaced: string[]) => void;
  /**
   * SA-818 (row 615): runs INSIDE this payment transaction, after the payment rows (and any
   * excess AdvancePayment) are written and before commit. A caller that must decide something
   * atomically with the money (the cash approval's PENDING -> APPROVED claim + link) does it
   * here: a throw rolls the money back with it. Absent -> behaviour is unchanged.
   */
  inTx?: (tx: any, result: StandalonePaymentResult, refs?: PaymentKeyRefs) => Promise<void>;
}

export class RecordInvoicePaymentDto {
  @IsNumber() @Min(0.01) amount: number;
  @IsEnum(PaymentMethod) method: PaymentMethod;
  @IsOptional() @IsString() reference?: string;
  /** W-1474 R2: a CHECK's details (payment-check-fields.ts): the check number is the reference; a post-dated date is stored. */
  @IsOptional() @IsString() @MaxLength(64) checkNumber?: string;
  @IsOptional() @IsString() checkDate?: string;
  @IsOptional() @IsString() @MaxLength(120) bankName?: string;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsDateString() paidAt?: string;
  /** Date the money lands in the bank. May be in the future (post-dated check). */
  @IsOptional() @IsDateString() settledAt?: string | null;
  @IsOptionalNotNull() @IsNumber() @Min(0) bankCharges?: number;
  @IsOptional() @IsEnum(["DRAFT", "PAID"]) status?: string;
  /** Row 498: a STAFF resend of a payment refused 409 DUPLICATE_PAYMENT_REF; recorded with one audit row. Ignored for any other role. */
  @IsOptional() @IsBoolean() recordAnyway?: boolean;
}

export class UpdatePaymentDto {
  /** W-3635: omit the amount or the method to keep the stored one. */
  @IsOptionalNotNull() @IsNumber() @Min(0.01) amount?: number;
  @IsOptionalNotNull() @IsEnum(PaymentMethod) method?: PaymentMethod;
  /** W-663: omit to keep the stored reference; send null to clear it (an emptied edit field). */
  @IsOptional() @IsString() reference?: string | null;
  /** W-1474 R2: a CHECK's details (payment-check-fields.ts): the check number is the reference; a post-dated date is stored. */
  @IsOptional() @IsString() @MaxLength(64) checkNumber?: string | null;
  @IsOptional() @IsString() checkDate?: string | null;
  @IsOptional() @IsString() @MaxLength(120) bankName?: string | null;
  /** W-663: omit to keep the stored notes; send null to clear them. */
  @IsOptional() @IsString() notes?: string | null;
  @IsOptional() @IsDateString() paidAt?: string;
  /** Omit to preserve the stored bank date; send null to clear it. */
  @IsOptional() @IsDateString() settledAt?: string | null;
  @IsOptionalNotNull() @IsNumber() @Min(0) bankCharges?: number;
  @IsOptional() @IsEnum(["DRAFT", "PAID", "VOID"]) status?: string;
  /** Row 752: a STAFF resend of an edit refused 409 DUPLICATE_PAYMENT_REF; saved with one audit row. Ignored for any other role. */
  @IsOptional() @IsBoolean() recordAnyway?: boolean;
}

export class AllocationDto {
  @IsString() @IsNotEmpty() invoiceId: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) amount: number;
  /**
   * W-1471 A2: the server-issued balance the screen showed for this invoice (the list's `balanceDue`, later the
   * preview's `balanceBefore`); never computed by a client. Optional until A7's app-version floor. Not part of the
   * Idempotency-Key request hash, so a resend with fresher figures is the same request.
   */
  @IsOptionalNotNull() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) seenBalance?: number;
  /** W-1503 A3: an amount the person typed (a preview pin, "Set by you"). Not in the request hash. */
  @IsOptional() @IsBoolean() handSet?: boolean;
}

export class StandalonePaymentDto {
  @IsString() @IsNotEmpty() customerId: string;
  @IsNumber() @Min(0.01) totalAmount: number;
  @IsEnum(PaymentMethod) method: PaymentMethod;
  @IsOptional() @IsDateString() paidAt?: string;
  /** Date the money lands in the bank; applied to every row of the allocation group. */
  @IsOptional() @IsDateString() settledAt?: string | null;
  @IsOptionalNotNull() @IsNumber() @Min(0) bankCharges?: number;
  @IsOptional() @IsString() reference?: string;
  /** W-1474 R2: a CHECK's details (payment-check-fields.ts): the check number is the reference; a post-dated date is stored. */
  @IsOptional() @IsString() @MaxLength(64) checkNumber?: string;
  @IsOptional() @IsString() checkDate?: string;
  @IsOptional() @IsString() @MaxLength(120) bankName?: string;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsEnum(["DRAFT", "PAID"]) status?: string;
  /** Row 498: a STAFF resend of a payment refused 409 DUPLICATE_PAYMENT_REF; recorded with one audit row. Ignored for any other role. */
  @IsOptional() @IsBoolean() recordAnyway?: boolean;
  @IsArray()
  // Post-dated check payments PR-1 (additive-only, no behavior change for any real request —
  // every existing caller allocates to a handful of invoices): caps a standalone payment's
  // waterfall allocation so a malformed/adversarial request can't force an unbounded per-row
  // fan-out.
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => AllocationDto)
  allocations: AllocationDto[];
  /** W-1503 A3: the invoices the person picked (absent = every open invoice). Not in the request hash. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_ALLOCATION_ROWS)
  @IsString({ each: true })
  scopeInvoiceIds?: string[];
  /** W-2139: a server "first invoice": paid first, the rest oldest first. Not in the request hash. */
  @IsOptional()
  @IsString()
  firstInvoiceId?: string;
}

export class WriteOffDto {
  @IsString() @IsNotEmpty() @MaxLength(500) reason: string;
}

/** P5-12: advance a CHECK payment through its lifecycle. */
export class SetCheckStatusDto {
  @IsEnum(CheckStatus) status: CheckStatus;
  /** NSF fee to bill the customer when status = BOUNCED (omit or 0 = no fee). */
  @IsOptionalNotNull() @IsNumber() @Min(0) nsfFeeAmount?: number;
  /** The true landing date, meaningful with status = CLEARED; sets clearedAt and settledAt. */
  @IsOptional() @IsDateString() settledAt?: string;
  /** W-1797 box 1 (a): on a WRITTEN_OFF invoice, confirms the returned check joins its write-off. Without it: 409. */
  @IsOptional() @IsBoolean() ackWriteOffGrow?: boolean;
}

/** W-1797 box 1 (a): the confirm flag of a staff payment void or delete on a WRITTEN_OFF invoice. */
export class WriteOffGrowAckDto {
  @IsOptional() @IsBoolean() ackWriteOffGrow?: boolean;
}

/**
 * W-1899: the body of a staff payment void (PATCH .../void and DELETE): the write-off ack plus, for a confirmed payment
 * whose receipt kept credit, why. Nothing else is accepted from a client. The values equal
 * `PAYMENT_VOID_CLIENT_REASON_VALUES` in packages/types/api/payment-void-impact.ts (pinned by void-payment.dto.spec.ts).
 */
export class VoidPaymentDto extends WriteOffGrowAckDto {
  @IsOptional() @IsIn(["STAFF_VOID", "MISAPPLIED"]) reason?: "STAFF_VOID" | "MISAPPLIED";
}
