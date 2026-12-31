import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { useRouter } from "next/navigation";
import type { CreateSaleDto } from "@/lib/api/orders";
import type { Customer } from "@/lib/api/customers";
import type { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import type { useSaleAttemptKey } from "@/lib/use-sale-attempt-key";
import { isSaleVoided, type UnknownSale } from "@routeflow/types/sale-attempt";
import { roundMoney } from "@routeflow/pricing";
import { keepHeldSale, readHeldSale, type InvoiceDraftSnapshot } from "@/lib/invoice-draft-storage";
import { buildSaleDto } from "@/lib/sale-dto";
import { codedToastCopy, LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import { saleLineStaffPriced } from "@/lib/sale-line-pricing";
import { priceRightsRefusalCopy } from "@/lib/price-rights-copy";
import { useInvoiceCreateAnswer } from "../invoice-create-answer";
import { saleUndoAction } from "../sale-undo";
import { useInvoiceLedSwitch } from "@/lib/invoice-first-business";
import { STAFF_ACCESS_COPY, useStaffAccess } from "@/lib/staff-access";
import { DRAFT_WITH_RETURN_COPY, useSaleReturn } from "./SaleReturn";
import {
  saleUnitPriceField,
  unitPayload,
  type InvoiceUnitFields,
} from "../invoice-line-unit-adapter";

export interface LineItemState extends InvoiceUnitFields {
  discount: number;
  taxable: boolean;
  /** W-2606: added by "Add a charge": a typed fee line with no product. */
  charge?: boolean;
  category?: string; // product category — for the per-category margin floor
  was?: LineItemState; // W-3272: the line before the typing in its product field (never sent or stored)
}

/**
 * W-1870 V1: why a New sale line cannot be sold, or null. THE one predicate: a line the sale sends, the footer counts and
 * Create allows is a line with no issue; a blank untouched row is ignored. A sale never drops a line silently.
 */
const QTY_MISSING_COPY = "Enter a quantity of 1 or more, or remove this line.";
const QTY_WHOLE_COPY = "Enter a whole number of 1 or more.";
const PICK_PRODUCT_COPY =
  "Pick a product from the list, use “Add a charge” for a fee, or remove this line.";
const CHARGE_COPY = "Enter a name and a price for this charge, or remove it.";
export const SALE_BLOCKED_COPY = "Fix the marked line to create the sale.";
/** W-2606: a marked line is a charge only while it has no product. */
export const isCharge = (it: { charge?: boolean; productId?: string }): boolean =>
  !!it.charge && !it.productId;

export const saleLineIssue = (it: {
  charge?: boolean;
  productId?: string;
  description?: string;
  unitPrice: number | string;
  qty: number | string;
}): string | null => {
  if (isCharge(it)) {
    // asked for by the person, so an untouched charge is never silently ignored
    if (!(it.description ?? "").trim() || !(Number(it.unitPrice) > 0)) return CHARGE_COPY;
  } else if (!it.productId) {
    return (it.description ?? "").trim() !== "" || Number(it.unitPrice) > 0
      ? PICK_PRODUCT_COPY
      : null;
  }
  const q = Number(it.qty);
  if (!(q > 0)) return QTY_MISSING_COPY;
  return Number.isInteger(q) ? null : QTY_WHOLE_COPY;
};

/** The row's sentence. Without price rights there is no "Add a charge" button to point to. */
export function saleLineMessage(
  it: Parameters<typeof saleLineIssue>[0],
  canAddCharge: boolean,
): string | null {
  const issue = saleLineIssue(it);
  return issue === PICK_PRODUCT_COPY && !canAddCharge
    ? "Pick a product from the list, or remove this line."
    : issue;
}

/** The lines a New sale sells: products and charges with no issue. */
export function soldLinesOf(lines: LineItemState[]): LineItemState[] {
  return lines.filter((it) => (it.productId || isCharge(it)) && !saleLineIssue(it));
}

type SaleRequest = CreateSaleDto & { paymentTermsLabel?: string };

interface SaleSubmitDeps {
  items: LineItemState[];
  customer: Customer | null;
  saleLocked: boolean;
  priceBlocked: boolean;
  issueDate: string;
  dueDate: string;
  dueDateEditedRef: React.RefObject<boolean>;
  saleToday: string | undefined;
  terms: string;
  termsWire: () => string | undefined;
  notesWire: () => string | undefined;
  adjustment: number;
  reference: string;
  subject: string;
  deliveredNow: boolean;
  deliveredOn: string;
  setErrors: (errors: Record<string, string>) => void;
  setSaleUnknown: (unknown: UnknownSale | null) => void;
  /** W-3736: the kept draft says that the sale held a return. */
  setReturnTyped: (typed: boolean) => void;
  /** Where this person's unknown sale is kept, the form as it stands, and the way to fill it again. */
  heldKey: string | null;
  formRef: React.MutableRefObject<object | null>;
  fillForm: (form: InvoiceDraftSnapshot) => void;
  saleKey: ReturnType<typeof useSaleAttemptKey>;
  createSale: {
    mutate: (
      body: CreateSaleDto & { idempotencyKey?: string },
      options: {
        onSuccess: (inv: { id: string; status?: string; amountPaid?: unknown }) => void;
        onError: (err: unknown) => void;
      },
    ) => void;
  };
  rw: ReturnType<typeof useRestrictionWarningRetry>;
  draft: { clear: () => void; close: () => void };
  revertToDraft: { mutateAsync: (id: string) => Promise<unknown> };
  toast: ReturnType<typeof useToast>["toast"];
  router: ReturnType<typeof useRouter>;
  unitRefusal: (err: unknown, lines: LineItemState[]) => string | null;
}

/** The New sale submit, moved out of page.tsx (W-2585, SA-065). */
export function useSaleSubmit({
  items,
  customer,
  saleLocked,
  priceBlocked,
  issueDate,
  dueDate,
  dueDateEditedRef,
  saleToday,
  terms,
  termsWire,
  notesWire,
  adjustment,
  reference,
  subject,
  deliveredNow,
  deliveredOn,
  setErrors,
  setSaleUnknown,
  setReturnTyped,
  heldKey,
  formRef,
  fillForm,
  saleKey,
  createSale,
  rw,
  draft,
  revertToDraft,
  toast,
  router,
  unitRefusal,
}: SaleSubmitDeps) {
  const answer = useInvoiceCreateAnswer(useToast(), router); // W-3296: its message closes on the next press
  // W-2616: a sale's invoice is edited as it stands, so the toast has no Undo (W-2604 brings a true one).
  const invoiceLed = useInvoiceLedSwitch() === true;
  const { limited } = useStaffAccess(); // W-3531: moving it back to a draft is the admin's
  const sayBlocked = (title: string) => void toast({ title, variant: "error" });
  const saleReturn = useSaleReturn(customer, sayBlocked, setReturnTyped);
  const lastSaleRef = React.useRef<{
    saleDto: SaleRequest;
    saleLines: LineItemState[];
    send: boolean;
  } | null>(null);
  // Back on the page after leaving an unknown sale: the same lock, cart and key.
  React.useEffect(() => {
    const held = readHeldSale(heldKey);
    if (!held) return;
    saleKey.resume(held.saleKey, held.unknown);
    lastSaleRef.current = {
      saleDto: held.saleDto as SaleRequest,
      saleLines: held.form.lines as LineItemState[],
      send: held.send,
    };
    fillForm(held.form);
    const { customerId, inlineReturn } = held.saleDto as SaleRequest;
    if (inlineReturn)
      saleReturn.setSentReturn({
        ...{ customerId, lines: inlineReturn },
        credit: held.returnCredit ?? 0,
      });
    setSaleUnknown(held.unknown);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per person, on opening
  }, [heldKey]);
  function tryAgain() {
    const last = lastSaleRef.current;
    if (last) postSale(last.saleDto, last.saleLines, last.send);
  }
  function startNew() {
    saleKey.startNew();
    setSaleUnknown(null);
    keepHeldSale(heldKey, null);
    draft.close(); // the cart still on the page may be that sale: never offer it later
  }
  /** The ONE New sale request body: handleSubmitSale posts it and the footer prices it (W-1755). */
  function saleBodyOf(lines: LineItemState[], send: boolean, asDraft?: boolean) {
    // Only a genuinely backdated sale carries orderDate: on a deliveredNow sale the
    // server uses it as deliveredAt, so an untouched date must stay unsent to keep
    // deliveredAt at the full current timestamp rather than midnight UTC.
    const backdatedTo = !limited && issueDate && issueDate !== saleToday ? issueDate : undefined;
    // W-3531: handed over now needs no day, and the business's day may have turned since this page last looked
    const deliveredToday = limited && deliveredNow && deliveredOn <= (saleToday ?? "");
    return buildSaleDto({
      customerId: customer?.id ?? "",
      items: soldLinesOf(lines).map((it) => {
        // W-2606: the server's unlisted line: no stock, taxed at the regular rate.
        if (isCharge(it))
          return {
            name: it.description.trim(),
            unitPrice: roundMoney(Number(it.unitPrice)),
            qty: Number(it.qty),
          };
        return {
          productId: it.productId,
          qty: Number(it.qty),
          // A unit line omits unitPrice unless the operator moved it off the picked unit's price (the server
          // prices it from the ladder; a typed price off it is a one-time DISCOUNTED / MANUAL price).
          ...saleUnitPriceField(it),
          ...unitPayload(it),
          ...(saleLineStaffPriced(it) && it.overrideReason?.trim()
            ? { overrideReason: it.overrideReason.trim() }
            : {}),
          // Defense in depth (#1176 review): boxedUnitsPerBox() already keeps unitsPerBox out of
          // item state for upb<=1, but a read site should never trust a single write-side guard.
          ...((it.unitsPerBox ?? 0) > 1 ? { boxes: it.boxes ?? 0, pieces: it.pieces ?? 0 } : {}),
        };
      }),
      adjustment,
      referenceNumber: reference,
      subject,
      // W-2627: a draft has no delivery and no delivery day (the server refuses one today or before).
      deliveredNow: asDraft ? false : deliveredNow,
      deliveredOn: asDraft || deliveredToday ? undefined : deliveredOn || undefined,
      asDraft,
      notes: notesWire(),
      orderDate: backdatedTo,
      dueDate: (terms || dueDateEditedRef.current) && dueDate ? dueDate : undefined,
      terms: termsWire(),
      paymentTermsLabel: terms || undefined,
      send,
    });
  }

  /**
   * "New sale" submit — creates an order AND its invoice (POST /orders/sell) so the
   * invoice is always tied to an order. deliveredNow=true issues it immediately (van sale);
   * otherwise a PENDING order + DRAFT invoice is created (sent now only when `send`).
   */
  function handleSubmitSale(send: boolean, lines: LineItemState[] = items, asDraft?: boolean) {
    if (saleLocked || priceBlocked || lines.some((it) => saleLineIssue(it))) return;
    const saleLines = soldLinesOf(lines);
    const errs: Record<string, string> = {};
    if (!customer) errs.customer = "Please select a customer.";
    // charges alone are a fee: an order needs a product
    if (!saleLines.some((it) => it.productId))
      errs.items = limited
        ? "Add at least one product."
        : "Add at least one product. (For a fee or charge with no products, go back and choose “Fee or correction”.)";
    const charge = limited && saleLines.find(isCharge); // typed before the limit arrived
    if (charge) errs.items = STAFF_ACCESS_COPY.noCharge(charge.description.trim());
    if (Object.keys(errs).length > 0) {
      setErrors(errs);
      return sayBlocked(errs.customer ?? errs.items);
    }

    if (asDraft && saleReturn.typed()) return sayBlocked(DRAFT_WITH_RETURN_COPY);
    const inlineReturn = saleReturn.prepare();
    if (inlineReturn === null) return;
    const saleDto = { ...saleBodyOf(lines, send, asDraft), ...(inlineReturn && { inlineReturn }) };
    lastSaleRef.current = { saleDto, saleLines, send };
    postSale(saleDto, saleLines, send);
  }

  /**
   * Posts the sale under its Idempotency-Key (row 485). The same cart retried sends the SAME key, so the
   * server resumes the stored sale. An UNKNOWN outcome (a 5xx, a dropped connection, an error that names a
   * committed order or invoice) locks the cart behind SaleUnknownPanel; a success or a definitive refusal
   * unlocks it.
   */
  function postSale(
    saleDto: CreateSaleDto & { paymentTermsLabel?: string },
    saleLines: LineItemState[],
    send: boolean,
  ) {
    answer.close();
    // Row 510: a resubmit after the restriction warning carries the ack, so it is a new payload (a new key).
    const body = rw.attach(saleDto) as CreateSaleDto & { paymentTermsLabel?: string };
    // Try again after an unknown outcome must resend exactly what was sent (the ack included), under the held key.
    if (lastSaleRef.current) lastSaleRef.current = { ...lastSaleRef.current, saleDto: body };
    const idempotencyKey = saleKey.keyFor(JSON.stringify(body));
    createSale.mutate(
      { ...body, idempotencyKey },
      {
        onSuccess: (inv) => {
          saleKey.settle({ ok: true });
          setSaleUnknown(null);
          keepHeldSale(heldKey, null);
          draft.clear(); // the sale exists now (ROW 447)
          saleReturn.saved();
          // Read from the posted body: Try again resends it, whatever the form says by then.
          toast(
            body.asDraft
              ? { title: "Draft saved", variant: "success" }
              : {
                  title: deliveredNow || send ? "Invoice issued" : "Invoice saved",
                  variant: "success",
                  ...(invoiceLed || limited
                    ? {}
                    : saleUndoAction(inv, body, revertToDraft.mutateAsync, toast, router.push)),
                },
          );
          router.push(`/invoices/${inv.id}`);
        },
        onError: (err: unknown) => {
          saleKey.settle({ ok: false, error: err });
          const unknown = saleKey.unknown();
          setSaleUnknown(unknown);
          const form = formRef.current as InvoiceDraftSnapshot;
          keepHeldSale(
            heldKey,
            unknown && {
              ...{ saleKey: idempotencyKey, unknown, saleDto: body, send, form },
              returnCredit: saleReturn.credit,
            },
          );
          if (unknown) {
            // SA ruling (train S2): the outcome is unknown, so the sale may be committed. Drop the local draft:
            // the locked cart (kept for this tab) keeps "Try again" with the held key, while a restored draft
            // would mint a new key and could duplicate a committed sale.
            draft.clear();
            return; // locked: the panel offers Try again / Open / Start a new sale
          }
          if (isSaleVoided(err)) {
            answer.ask({
              title: "Your earlier sale was voided, cancelled or written off",
              description: `Nothing new was saved, and everything you entered is still here. Check recent ${limited ? "invoices" : "orders"} in another tab first. Saving again makes a new sale.`,
              variant: "warning",
              duration: LONG_TOAST_MS,
            });
            return;
          }
          if (rw.handle(err, () => postSale(saleDto, saleLines, send))) return; // row 510
          if (body.inlineReturn) saleReturn.refused(err);
          toast({
            title: "Could not create the sale",
            description:
              priceRightsRefusalCopy(err) ??
              unitRefusal(err, saleLines) ??
              codedToastCopy(err) ??
              "Please check your inputs and try again.",
            variant: "error",
          });
        },
      },
    );
  }

  return { saleBodyOf, handleSubmitSale, tryAgain, startNew, saleReturn };
}
