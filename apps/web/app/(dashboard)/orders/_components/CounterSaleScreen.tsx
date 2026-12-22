"use client";

import * as React from "react";
import { useArmedEnter } from "@/lib/armed-enter";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { Camera } from "lucide-react";
import { Button, TAP_TARGET, cn } from "@routeflow/ui/web";
import {
  formatReceiptMoney as money,
  isCalendarDay,
  normalizeBoxesPieces,
  roundMoney,
  type ParkedCartPayload,
  type SellLevel,
} from "@routeflow/pricing";
import type {
  CounterSaleItem,
  CounterSaleRequest,
  CounterSalePaymentMethod,
  CounterSaleResponse,
} from "@routeflow/types";
import { API_ERROR_CODES, CREDIT_WORDS, staffMay } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { useOptionalAuth } from "@/lib/auth-context";
import {
  setCounterCartBusy,
  setCounterCartHasLines,
  setCounterDiscardHook,
} from "@/lib/counter-cart-signal";
import { useSellableCustomers } from "@/lib/api/sellable-customers";
import { useTrackedCategories } from "@/lib/api/tracked-categories";
import { useCreateDraft } from "@/lib/api/drafts";
import { DidYouMeanPicker } from "@/components/scan/DidYouMeanPicker";
import { CounterLiveMatches, useCounterLiveMatches } from "./CounterLiveMatches";
import {
  COUNTER_SHIP_FAILED_COPY,
  COUNTER_SHIP_WALK_IN_CAPTION,
  counterShipDraftInput,
} from "@/lib/counter-ship-handoff";
import {
  useCounterSaleByKey,
  useCounterSaleGate,
  useCreateCounterSale,
} from "@/lib/api/counter-sale";
import { usePermissionDeniedWatcher } from "@/lib/api/my-permissions";
import { displayProductName } from "@/lib/product-display";
import {
  COUNTER_LOOKUP_FAILED_COPY,
  COUNTER_OFFLINE_COPY,
  COUNTER_DISCARD_COPY,
  COUNTER_OUTCOME_UNKNOWN_COPY,
  COUNTER_NO_ACCESS_COPY,
  COUNTER_SALES_DISABLED_COPY,
  counterSaleGate,
  isTenderShortCopy,
  paymentProblemCopy,
  cartTotals,
  amountDue,
  changeDue,
  clearHeldAttempt,
  counterSaleErrorCopy,
  finalCounterSaleCopy,
  heldAttemptKey,
  isCounterSaleIncomplete,
  isCounterSaleNotFound,
  isDefinitiveCounterSaleRefusal,
  isFinalSaleMessage,
  isNotSentOffline,
  newIdempotencyKey,
  paymentMethodOptions,
  preselectFulfilment,
  quickTenderOptions,
  tenderNeedsSecondEnter,
  readAutoPrint,
  readHeldAttempt,
  resolveTender,
  validatePayment,
  writeAutoPrint,
  writeHeldAttempt,
  COUNTER_CHECK_POSTDATED_COPY,
  COUNTER_CHECK_ZONE_FAILED_COPY,
  COUNTER_ORDER_DATE_ZONE_FAILED_COPY,
  COUNTER_CHECK_ZONE_LOADING_COPY,
  isPostdatedCheck,
  isCounterSaleHandledError,
} from "@/lib/counter-sale";
import { calendarDayInZone } from "@/lib/calendar-date";
import { useTenantTimeZoneQuery } from "@/lib/tenant-timezone";
import { keptSaleHref } from "@/lib/kept-draft-invoice";
import { receiptCustomerName, type ReceiptBusinessProfile } from "@/lib/counter-receipt";
import { isCounterSaleDayClosed } from "@/lib/day-closed-copy";
import { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import { CounterPaymentNotRecorded } from "./CounterPaymentNotRecorded";
import { CounterCreditOverLimit } from "./CounterCreditOverLimit";
import { CounterReceiptBody } from "./CounterReceiptBody";
import { CounterCustomerCredit } from "./CounterCustomerCredit";
import { CounterGateOffline } from "./CounterGateOffline";
import {
  CounterCustomerMatches,
  noMatchAddShows,
  useCustomerListbox,
} from "./CounterCustomerMatches";
import {
  CounterLastSale,
  lastSaleNoteFrom,
  useLastSaleNote,
  type LastSaleNote,
} from "./CounterLastSale";
import { useCounterLineUndo } from "./useCounterLineUndo";
import { CounterReturnsMount, useCounterInlineReturn } from "./useCounterInlineReturn";
import { COUNTER_SCAN_FAILED_COPY } from "./useCounterSaleScan";
import { useCounterReprice } from "./useCounterReprice";
import { useElementOffScreen } from "./useElementOffScreen";
import { repriceLines } from "./counter-sale-reprice";
import { QTY_TOO_LARGE_COPY } from "./counter-qty-refusal";
import { PRICE_LAYER_TOO_MANY_COPY } from "@/components/PriceLayerNotice";
import { startsScanRun } from "@/lib/scan-run";
import { CartMovableList } from "@/components/CartMovableList";
import { useCartLineOrder } from "@/lib/use-cart-line-order";
import { unlockScanCue } from "@/lib/scan-cue";
import { isTouchFirst } from "@/lib/touch-first";
import { cameraFrameBlocked, counterDialogOpen, scanPauseHeld } from "./counter-scan-guard";
import { fitCameraRoom, isMdUp } from "./counter-camera-room";
import { CounterCameraStrip, useCameraScanEngine } from "./CounterCameraStrip";
import { scrollPageToTop } from "@/lib/scroll-top";
import { useCounterLiveCart } from "./useCounterLiveCart";
import { liveCartKey } from "@/lib/counter-live-cart-keys";
import { PlaceTotals } from "@/components/ProductTotals";
import { addScannedProduct, stepLine, type SaleLine, type StepUnit } from "./counter-sale-scan";
import { COUNTER_LICENSE_NOTE, CounterLineRow } from "./CounterLineRow";
import type { CounterPriceEdit } from "./CounterLinePriceEdit";
import {
  applyPriceEdit,
  discountsTotal,
  lineNeedingReason,
  resetPriceEdit,
} from "./counter-sale-price-edit";
import {
  isBoxedLine,
  lineQtyLabel,
  restoreLine,
  setLineQty,
  type TypedQty,
  setLineNote,
  takeLine,
  toSaleItem,
} from "./counter-sale-line-edit";
import { handsBackToScan, isQtyBox } from "./counter-qty-keys";
import { useCounterSaleScan } from "./useCounterSaleScan";
import { CounterScanFeedback } from "./CounterScanFeedback";
import { useCounterNewItem } from "./CounterNewItem";
import { CounterBuyerChoice } from "./CounterBuyerChoice";
import { CounterRunningTotal } from "./CounterRunningTotal";
import { LineCountChip } from "./LineCountChip";
import { BUYER_REASON_COPY, kindOfPick } from "./counter-buyer-choice";
import { useCounterBuyerChoice } from "./useCounterBuyerChoice";
import { useCounterLineStock } from "./counter-line-stock";
import { useNewCustomerDoor } from "./useNewCustomerDoor";
import { useCounterScanFocus } from "./useCounterScanFocus";
import { CounterReceiptActions } from "./CounterReceiptActions";
import { CounterTodaysSales } from "./CounterTodaysSales";
import { CounterDateChip, CounterDateReminder } from "./CounterDateChip";
import { dateIfNotToday, isOrderDateRefusalCopy } from "@/lib/counter-order-date";
import { ParkedSales } from "./ParkedSales";
import { QuickKeysGrid } from "./QuickKeysGrid";
import { CounterCheckDetails } from "./CounterCheckDetails";
import {
  CounterPartPayCreditError,
  CounterPartPayField,
  CounterPartPaySplit,
} from "./CounterPartPay";
import { useCounterCustomerCredit } from "@/lib/api/counter-customer-credit";
import { useCounterTenderDefault } from "./useCounterTenderDefault";
import {
  isPartPayProblemCopy,
  counterPaymentAmount,
  partPayAmountProblem,
  partPaySplit,
  partPayEqualsTotal,
  partPayOverTotalProblem,
  isPartPayOverTotalCopy,
  creditMayApply,
  isPartPayExceedsTotal,
  PART_PAY_FULL_COPY,
  TENDER_NOT_NUMBERS_COPY,
  onAccountCopy,
  onAccountLabel,
  ON_ACCOUNT_ARM_COPY,
  tenderAmount,
  tenderIntent,
  tenderTextProblem,
} from "@/lib/counter-part-pay";
import { ReadOnlyHint, WriteButton, useReadOnlyGate } from "@/lib/read-only-gate";
import { isFamilyProduct } from "@/lib/product-search-groups";

interface PickedCustomer {
  id: string;
  businessName: string;
  email?: string | null;
  pricingTier?: number | null;
  fulfillPath?: string | null;
  /** the system walk-in customer record (a pick of it is still a walk-in on the receipt) */
  isWalkIn?: boolean | null;
  /** owes no sales tax and no levy: the estimate, the order and the invoice all say so */
  isTaxExempt?: boolean | null;
}

export { lineQtyLabel, toSaleItem } from "./counter-sale-line-edit";

/** An empty Enter in the scan box moves to the payment only this long after the last scan submit or scan-box keystroke. */
export const EMPTY_ENTER_QUIET_MS = 150;

/** SA-1071 K3: what the latest scan did, so the camera's Undo can take that one read back. */
interface LastRead {
  tempId: string;
  created: boolean;
  n: number;
  level: SellLevel;
  qtyAfter: number;
}

export function CounterSaleScreen() {
  const readOnlyGate = useReadOnlyGate();
  const router = useRouter();
  const gate = useCounterSaleGate();
  usePermissionDeniedWatcher();
  // CQ-30: once the capability check has failed, the retry panel stays up for the WHOLE refetch. React Query flips a failed,
  // data-less lookup back to "loading" the moment it refetches; without this the panel gave way to the blank loading
  // placeholder for the length of the request. It leaves only when the lookup settles (the sale UI, or the panel again).
  const gateWasFailedRef = React.useRef(false);
  if (gate.failed) gateWasFailedRef.current = true;
  else if (!gate.loading) gateWasFailedRef.current = false;
  const keepRetryPanel = gate.failed || (gate.loading && gateWasFailedRef.current);
  const createSale = useCreateCounterSale();
  const rw = useRestrictionWarningRetry(); // row 510: staff warning + override dialog
  const lookupSale = useCounterSaleByKey();
  const createDraft = useCreateDraft();
  const authUser = useOptionalAuth()?.user;
  // POS-5 / SA-762r: the ONE price-edit gate (operator + admin). False = no price control exists on the screen.
  const mayEditPrices = staffMay(authUser?.role, "EDIT_LINE_PRICE", gate.deniedGroups ?? []);
  // A held attempt is scoped to the signed-in tenant + user: it never stores or restores for anyone else (or when unknown).
  const heldKey = heldAttemptKey(authUser?.tenantSlug, authUser?.id);
  const liveKey = liveCartKey(authUser?.tenantSlug, authUser?.id);
  const scanRef = React.useRef<HTMLInputElement>(null);
  // One Idempotency-Key per SALE. It lives until a DEFINITIVE answer (any 2xx, or a 4xx that proves nothing was written) or a
  // reset; after a 5xx / network error / timeout the outcome is UNKNOWN, the sale is locked and "Try again" re-sends this same
  // body with this same key. Editing is impossible while it is held, so there is no "the request changed" renewal.
  const attemptRef = React.useRef<{
    key: string;
    dto: CounterSaleRequest;
    next: boolean;
    unknown: boolean; // true once an attempt came back UNKNOWN: from then on only a 2xx or the lookup's 404 settles it
  } | null>(null);
  // The total and change the clerk SAW (client figures) when the sale was submitted: compared with the server's on the way out.
  const estimateRef = React.useRef({ total: 0, change: 0 });
  const [outcomeUnknown, setOutcomeUnknown] = React.useState(false);
  // Row 466: where the sale landed when the call failed AFTER it committed (the invoice, else the order).
  const [recordedHref, setRecordedHref] = React.useState<string | null>(null);
  const [heldCorrupt, setHeldCorrupt] = React.useState(false); // a stored attempt was unreadable: locked, only "recent sales" or discard
  const [lookupFailed, setLookupFailed] = React.useState(false); // "Check sale status" itself failed (not a 404 answer)
  // CQ-29: the key of a sale that got no answer for want of a connection. The form is usable again, and the next Complete reuses
  // it: the server answers an identical retry with the same sale, and a changed cart with a key mismatch (never a second sale).
  const offlineKeyRef = React.useRef<string | null>(null);
  const submittingRef = React.useRef(false);
  const customerFindRef = React.useRef<HTMLInputElement>(null);
  // B1210: "Ship this order instead" is an intent that completes on its own once the cart can be handed over (a customer is
  // picked, no scan is still resolving). A walk-in keeps the intent open while the clerk finds a customer.
  const [shipIntent, setShipIntent] = React.useState(false);
  const [shipFailed, setShipFailed] = React.useState(false);
  const shipRunningRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const awaitingCustomerRef = React.useRef(false);

  const [customer, setCustomer] = React.useState<PickedCustomer | null>(null); // null = Walk-in customer (once chosen)
  // S5: null is NOT a walk-in until the clerk says so. Complete waits on this.
  const buyerChoice = useCounterBuyerChoice();
  const restoreBuyer = buyerChoice.restore;
  const [customerSearch, setCustomerSearch] = React.useState("");
  const [lines, setLines] = React.useState<SaleLine[]>([]);
  const [lastSale, setLastSale] = useLastSaleNote(lines.length); // CQ-17: the order "Complete & next" just finished
  const [scanText, setScanText] = React.useState("");
  // SA-1059: on a phone or tablet the clerk scans with the camera and the cursor stays out of the scan field (no keyboard over
  // the picture). Read once per mount; a desktop till (and jsdom) answers false and nothing below shows or changes.
  const [touchFirst] = React.useState(() => isTouchFirst());
  // The strip's OPEN state is the clerk's choice and survives every pause (receipt, locked cart, a picker or a retry waiting).
  const [cameraOpen, setCameraOpen] = React.useState(false);
  const cameraEngine = useCameraScanEngine(); // the screen's, so it outlives the strip that a receipt unmounts
  const scanBarRef = React.useRef<HTMLDivElement>(null);
  const cameraRoomRef = React.useRef<HTMLDivElement>(null);
  const [method, setMethod] = React.useState<CounterSalePaymentMethod>("CASH");
  // SA-933: the customer's terms set the default tender until the tender is decided (the clerk, or any restored sale).
  const tenderDefault = useCounterTenderDefault({
    customerId: customer && !customer.isWalkIn ? customer.id : null,
    setMethod,
  });
  const decideTender = tenderDefault.decide;
  const resetTenderDefault = tenderDefault.reset;
  const defaultTender = tenderDefault.defaultTender;
  const chooseMethod = (m: CounterSalePaymentMethod) => {
    decideTender(); // the clerk's own choice: the default never overrides it
    // The tender is shared across methods: a cash amount typed for another method must not arrive in the Amount paying now
    // field as a silent part payment. Blank is a full payment. (Restores set the method directly and keep what was saved.)
    if (m !== method && (m === "CHECK" || m === "CARD")) setTendered("");
    setMethod(m);
  };
  const [tendered, setTendered] = React.useState("");
  const [reference, setReference] = React.useState("");
  const [checkDate, setCheckDate] = React.useState(""); // "" = today (the business's day)
  const [orderDateSet, setOrderDate] = React.useState(""); // W-1188: the day the clerk chose; read through `orderDate` below
  // SA-1026: "Check not received yet" under Check (named customer): sent as On account + expectedMethod CHECK.
  const [checkNotReceived, setCheckNotReceived] = React.useState(false);
  const [error, setError] = React.useState("");
  const [receipt, setReceipt] = React.useState<CounterSaleResponse | null>(null);
  // Set only when the receipt came from "Check sale status": the cash the clerk ENTERED on the attempt (the server stores
  // no cash tendered), so the receipt can show tendered and change, labelled "as entered".
  const [enteredTender, setEnteredTender] = React.useState<number | null>(null);
  const [autoPrint, setAutoPrint] = React.useState(false);

  React.useEffect(() => setAutoPrint(readAutoPrint()), []);
  // A held UNKNOWN attempt survives leaving the screen: restore the locked sale with the SAME key and body.
  React.useEffect(() => {
    const held = readHeldAttempt(heldKey);
    if (!held || attemptRef.current) return;
    if (held === "corrupt") {
      // Something was held but cannot be trusted: stay LOCKED (a sale may have been written); the payload is already dropped.
      setHeldCorrupt(true);
      setOutcomeUnknown(true);
      return;
    }
    attemptRef.current = {
      key: held.key,
      dto: held.dto as CounterSaleRequest,
      next: held.next,
      unknown: true,
    };
    estimateRef.current = held.estimate ?? { total: 0, change: 0 };
    setLines(held.lines as SaleLine[]);
    setCustomer((held.customer as PickedCustomer | null) ?? null);
    restoreBuyer((held.customer as PickedCustomer | null) ?? null, true); // that sale was already sent: its buyer was chosen
    decideTender(); // a held sale keeps the tender it was sent with
    setMethod(held.method as CounterSalePaymentMethod);
    setTendered(held.tendered ?? "");
    setReference(held.reference ?? "");
    setCheckDate(isCalendarDay(held.checkDate) ? held.checkDate : "");
    setOrderDate((held.dto as CounterSaleRequest).orderDate ?? ""); // the attempt's own date, never re-derived
    setOutcomeUnknown(true);
  }, [heldKey, restoreBuyer, decideTender]);
  // The scan field is ALWAYS focused: after every action, and whenever the sale view is showing.
  // While a walk-in sale waits for the customer to ship to, the customer field keeps focus instead.
  const { refocus, refocusAfterDialog, focusCustomerFind, refocusFromActive } = useCounterScanFocus(
    {
      scanRef,
      customerFindRef,
      awaitingCustomerRef,
    },
  );
  // CQ-18: a refusal shown in the checkout bar belongs to the cart that was refused. Any edit to the cart's lines (a scan, a
  // quantity, a removal, a re-price) makes it stale, so it goes. A FINAL message (the sale was voided / changed / saved
  // unpaid) is about a sale that exists and stays. The tender has its own rule just below.
  React.useEffect(() => {
    setError((e) => (isFinalSaleMessage(e) ? e : ""));
  }, [lines]);
  // Fixing the tender clears the "Enter at least $X" message and ONLY that one (never a server or final-sale error).
  const clearUnderpaidError = () =>
    setError((e) => (isTenderShortCopy(e) || e === TENDER_NOT_NUMBERS_COPY ? "" : e));
  const locked = outcomeUnknown; // every cart / payment control is disabled while the outcome is unknown
  const zoneRead = useTenantTimeZoneQuery();
  const { data: settings } = useQuery<ReceiptBusinessProfile>({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
  });
  // A check is dated against the BUSINESS's day. Until /settings has answered that day is unknown: nothing is judged (never
  // against UTC), a CHECK sale is refused with its own copy, and a failed read offers a retry.
  const zoneStatus = settings !== undefined ? "ready" : zoneRead.isError ? "failed" : "loading";
  const businessToday = () =>
    zoneStatus === "ready" ? calendarDayInZone(zoneRead.zone ?? "UTC") : "";
  const today = businessToday(); // for the Check fields; complete() reads the day again when it is pressed
  // W-1188, ONE rule everywhere: a chosen day equal to the business's today IS Today, so nothing is shown as dated, parked,
  // saved or sent for it. Derived at use from the business day (unknown while /settings loads), never re-run at a restore, so
  // a cart restored before the day is known still reads Today once it is. Complete, Park, the live-cart snapshot, the receipt
  // and the chip all read this one value. A sale parked on an earlier day keeps it and reads "Dated ...".
  const orderDate = dateIfNotToday(orderDateSet, today);
  // SA-748 section 1: the unfinished cart survives a refresh (restored UNLOCKED; a held attempt always wins).
  const liveCart = useCounterLiveCart({
    storeKey: liveKey,
    heldKey,
    snapshot: {
      lines,
      customer,
      method,
      tendered,
      reference,
      checkDate,
      orderDate,
      walkIn: buyerChoice.kind === "walk-in",
    },
    suspended: createSale.isPending || outcomeUnknown || receipt !== null,
    canRestore: lines.length === 0 && !receipt,
    onRestore: (snap) => {
      setLines(snap.lines as SaleLine[]);
      setCustomer((snap.customer as PickedCustomer | null) ?? null);
      buyerChoice.restore((snap.customer as PickedCustomer | null) ?? null, snap.walkIn === true);
      decideTender(); // a refreshed cart keeps the tender it was saved with
      setMethod(snap.method as CounterSalePaymentMethod);
      // The cash is not restored: prices may have moved since it was tapped, so it is entered against today's total. A
      // check or card PART amount is the clerk's stated figure, so it comes back (blank = a full payment).
      if (snap.method === "CHECK" || snap.method === "CARD") setTendered(snap.tendered);
      setReference(snap.reference);
      setCheckDate(snap.checkDate ?? "");
      setOrderDate(snap.orderDate ?? "");
    },
    onClearedElsewhere: () => {
      setLines([]);
      setCustomer(null);
      buyerChoice.reset();
      setReference("");
      setCheckDate("");
      setOrderDate("");
    },
  });
  const hasLines = lines.length > 0; // POS-7: the register header's Exit asks before discarding a cart with lines
  React.useEffect(() => {
    setCounterCartHasLines(hasLines);
    return () => setCounterCartHasLines(false);
  }, [hasLines]);
  // The register's "Discard this sale?" also drops the stored live cart, or it would come back next visit.
  const discardLiveCart = liveCart.discard;
  React.useEffect(() => {
    setCounterDiscardHook(discardLiveCart);
    return () => setCounterDiscardHook(null);
  }, [discardLiveCart]);
  // A sale POST, a ship draft save or an unknown sale outcome: the register's Exit must not leave (it would drop the receipt).
  const busy = createSale.isPending || createDraft.isPending || outcomeUnknown;
  React.useEffect(() => {
    setCounterCartBusy(busy);
    return () => setCounterCartBusy(false);
  }, [busy]);
  // Closing or reloading the tab mid-sale loses the attempt too: ask the browser to confirm while busy.
  React.useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);
  // POS-3: every LINE control (stepper, remove, note, Undo) is also off while the sale POST is in flight.
  // `sending` covers the sale request (set in `send`, validation refusals never reach it), so the freeze never depends on the mutation's own flag
  // re-rendering in time; `saleInFlight()` is the same truth for HANDLERS, which must no-op rather than lean on `disabled`.
  const [sending, setSending] = React.useState(false);
  const salePosting = createSale.isPending || sending;
  const saleInFlight = () => submittingRef.current || createSale.isPending;
  // A park / resume / discard request in flight (reported by ParkedSales): lines, scans and Complete wait for it, so the cart
  // that is parked is the cart that is cleared.
  const [parkBusy, setParkBusy] = React.useState(false);
  const parkBusyRef = React.useRef(false);
  const onParkBusy = (busy: boolean) => {
    parkBusyRef.current = busy;
    setParkBusy(busy);
  };
  const lineLocked = locked || salePosting || parkBusy;
  // W-1187 PR-2b: drag a line to any place; the array order is the order the sale is sent in. Focus goes back to the scan box.
  const lineMove = useCartLineOrder<SaleLine>({
    lines,
    setLines,
    idOf: (l) => l.tempId,
    labelOf: (l) => l.name,
    enabled: !lineLocked,
    afterMove: refocus,
    keyboardUndo: false, // the till's ONE key listener is the scan one (#4293): the toast's Undo button is the way back
  });
  // A KEYBOARD activation of a tender / method button (detail 0) keeps focus where it is, so Tab goes on to the next control.
  // One scan-focus owner (row 237): a digit typed while a NON-text control holds focus (a button, a checkbox, <body>)
  // is a scan or the start of one, so it goes to the scan box instead of starting an Enter on "Add note" or a stray shortcut.
  // Text fields, Ctrl/Meta/Alt combos and open dialogs are never redirected.
  // W-1188 scan hand-over: the date picker saw a scan's FIRST key, took no action and closed. While armed, the rest of the
  // scan's keys come through this one listener (no timing anywhere): typed into the scan box through state until focus is
  // there, then by the browser. Enter submits the whole code through the till's one scan entry.
  const handoverRef = React.useRef(false);
  const scanTextRef = React.useRef("");
  const submitScanRef = React.useRef<(text: string) => void>(() => undefined);
  React.useLayoutEffect(() => {
    scanTextRef.current = scanText;
  }, [scanText]);
  // the scan box's own onChange rules (frozen while a sale or park is in flight; a miss message goes at the next keystroke),
  // read through refs because the listener below is installed once. Assigned after `scan` exists.
  const typingFrozenRef = React.useRef<() => boolean>(() => false);
  const keystrokeRef = React.useRef<() => void>(() => undefined);
  const startScanHandover = (key: string) => {
    if (typingFrozenRef.current()) return; // a sale or park is in flight: the key is dropped, not queued ahead of the next scan
    handoverRef.current = true;
    keystrokeRef.current();
    scanTextRef.current += key;
    setScanText(scanTextRef.current);
  };
  React.useEffect(() => {
    if (receipt || locked) return;
    const disarm = () => {
      handoverRef.current = false;
    };
    window.addEventListener("pointerdown", disarm, true);
    const onHandover = (e: KeyboardEvent): void => {
      // AltGr (Ctrl+Alt on non-US layouts) types a character; any other combo is not part of a scan: pass through, stay armed
      const altGr = e.getModifierState?.("AltGraph") === true;
      if (!altGr && (e.ctrlKey || e.metaKey || e.altKey)) return;
      if (["Shift", "CapsLock", "Alt", "Control", "Meta"].includes(e.key)) return;
      const scanEl = scanRef.current;
      if (scanEl && document.activeElement === scanEl) {
        if (e.key.length !== 1) disarm(); // Enter (the form submits), Escape, Tab, arrows: the hand-over is over; letters type
        return;
      }
      // A code is never split: wherever the till's OWN refocus put the cursor (the customer search while a walk-in sale waits
      // for its buyer, or nowhere on a touch-first till), the keys keep going to the scan text. Only an open window ends it
      // here; a click, Tab or any other non-character key ends it below.
      if (counterDialogOpen()) return disarm();
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopImmediatePropagation();
        disarm();
        submitScanRef.current(scanTextRef.current);
        return;
      }
      if (e.key.length === 1) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (typingFrozenRef.current()) return;
        keystrokeRef.current();
        scanTextRef.current += e.key;
        setScanText(scanTextRef.current);
        lastScanActivityRef.current = performance.now();
        return;
      }
      disarm(); // Tab, Escape, arrows, Backspace: the key acts as usual
    };
    const onKey = (e: KeyboardEvent) => {
      if (handoverRef.current) return onHandover(e);
      // SA-1138: ONE run-start rule (lib/scan-run): any printable key, whatever its case, while focus is on something that is
      // not a text field (a button, a handle, the page) starts a scan, so the scan box takes it. Scans win over the g-then-x
      // shortcuts here (every page is still one Ctrl/Cmd+K or sidebar click away). A popover over the till (price history)
      // is a dialog with no text field in it, so it is the same rule. A Radix typeahead owner keeps its keys.
      if (e.defaultPrevented || !startsScanRun(e)) return;
      const scanEl = scanRef.current;
      if (!scanEl || document.activeElement === scanEl) return;
      if (counterDialogOpen()) return;
      scanEl.focus();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", disarm, true);
    };
  }, [receipt, locked]);
  // Row 112: the sticky checkout bar floats over the page below md; the screen reserves its measured height at the bottom so
  // the last cart line and the Cash/Card buttons can always scroll clear of it (the bar grows with an error or a change line).
  const [barHeight, setBarHeight] = React.useState(0);
  const barObserver = React.useRef<ResizeObserver | null>(null);
  // A CALLBACK ref: the bar mounts after the gate's loading render and again after the receipt view, so the observer is
  // attached whenever the element appears and torn down whenever it goes.
  const barRef = React.useCallback((el: HTMLDivElement | null) => {
    barObserver.current?.disconnect();
    barObserver.current = null;
    if (!el) return;
    const measure = () => setBarHeight(el.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    barObserver.current = new ResizeObserver(measure);
    barObserver.current.observe(el);
  }, []);
  // Rows 330a / 368: below md the checkout bar floats at the bottom of the scroll container. `position: sticky` stops at the
  // container's own padding (the shell's pb-24), so left alone the bar floated 96 px up with cart lines showing below it.
  // The bar's `bottom` is pulled down through that padding and the screen draws the same padding back in (a negative
  // margin), so the bar is the LAST thing in the scroll and rests at the real bottom: the only space reserved for it is its
  // own in-flow height. A control that takes focus mid-page (a quantity, Tab, the keyboard) is scrolled to the container's
  // bottom edge, under the floating bar, so the container's scroll-padding is exactly the bar's height. Let go on unmount.
  const [mainPad, setMainPad] = React.useState(0);
  React.useEffect(() => {
    const main = document.getElementById("main-content");
    // md+ lays the bar out in the payment column (static), so only the floating one needs this
    const floating = !window.matchMedia?.("(min-width: 768px)").matches;
    if (!main || !floating) {
      setMainPad(0);
      return;
    }
    setMainPad(parseFloat(getComputedStyle(main).paddingBottom) || 0);
    if (barHeight === 0) return;
    main.style.setProperty("scroll-padding-bottom", `${barHeight}px`);
    return () => {
      main.style.removeProperty("scroll-padding-bottom");
    };
  }, [barHeight]);
  // B1182: below md a toast would land on the floating bar. While the register is mounted the page publishes the bar's height
  // + 12px as --toast-bottom-inset (the toast viewport's own bottom offset reads it); md+ and unmount leave none.
  React.useEffect(() => {
    const root = document.documentElement;
    const mq = window.matchMedia?.("(min-width: 768px)");
    const apply = () => {
      if (barHeight > 0 && !mq?.matches)
        root.style.setProperty("--toast-bottom-inset", `${barHeight + 12}px`);
      else root.style.removeProperty("--toast-bottom-inset");
    };
    apply();
    mq?.addEventListener?.("change", apply);
    return () => {
      mq?.removeEventListener?.("change", apply);
      root.style.removeProperty("--toast-bottom-inset");
    };
  }, [barHeight]);
  const refocusAfterPointer = (e: React.MouseEvent) => {
    if (e.detail > 0) refocus();
  };
  const receiptHeadingRef = React.useRef<HTMLHeadingElement>(null);
  React.useEffect(() => {
    if (!receipt) refocus();
    else {
      // POS-1: keyboard focus lands on the receipt heading. CQ-33: without scrolling to it, and the page back at its top, so
      // a clerk who had scrolled the sale down to the Complete buttons reads the receipt from its first line.
      receiptHeadingRef.current?.focus({ preventScroll: true });
      scrollPageToTop();
    }
  }, [receipt, refocus]);

  const isWalkIn = customer === null;
  // SA-933 S4: the tenant's walk-in customer RECORD is a walk-in to the server too (it holds the sale to the full total).
  const walkInBuyer = isWalkIn || customer?.isWalkIn === true;
  // SA-1026: the choice belongs to Check with a named customer; any other tender, or no account, drops it
  const noAccount = !customer || !!customer.isWalkIn;
  React.useEffect(() => {
    if (method !== "CHECK" || noAccount) setCheckNotReceived(false);
  }, [method, noAccount]);
  // SA-1026 A-R2: ticking drops a number typed before it, so no park, held or refresh snapshot resumes as a Check in hand
  const onNotReceivedChange = (on: boolean) => {
    setCheckNotReceived(on);
    if (on) setReference("");
  };
  const checkDateValue = checkDate || today;
  // A held (outcome unknown) sale shows the date its attempt SENT, never one re-derived from today.
  const shownCheckDate =
    (outcomeUnknown ? attemptRef.current?.dto.payment.checkDate : undefined) ?? checkDateValue;
  const taxRate = (settings?.taxRate ?? 0) / 100;
  // The regulated levy and the exempt customer's $0 tax are in the estimate, so it is the receipt's figure to the cent
  // (CQ-01 / CQ-02 / CQ-28): the same saleTotals the order and invoice sums run.
  const { data: categoryRows, isSuccess: categoriesLoaded } = useTrackedCategories();
  const categories = React.useMemo(
    () => new Map((Array.isArray(categoryRows) ? categoryRows : []).map((c) => [c.id, c])),
    [categoryRows],
  );
  const totals = cartTotals(lines, taxRate, {
    categories,
    isTaxExempt: customer?.isTaxExempt === true,
  });
  // R7b 1.4: a walk-in sale cannot carry a licence-needing line. Say so at add (the server check at Complete stays authoritative).
  const needsLicense = (l: SaleLine) =>
    customer === null &&
    !!l.trackedCategoryId &&
    categories.get(l.trackedCategoryId)?.requiresLicense === true;
  const licenseNeeded = lines.some(needsLicense);
  const discounts = discountsTotal(lines, settings?.hideOriginalPrice === true); // POS-5: the `Discounts` row (display only; the total already includes it)
  const tenderedNum = tenderAmount(tendered);
  // W-863: a named customer's inline return nets against the sale; `payTotal` is what the till asks for.
  const namedCustomer = customer !== null && !customer.isWalkIn;
  const lineStock = useCounterLineStock(lines, namedCustomer ? customer.id : null); // SA-1086 PR-2: a note per line, never a gate
  const ret = useCounterInlineReturn(totals.total, namedCustomer, setError);
  const payTotal = ret.payTotal;
  // the server owns what credit it applies: the same shared statement read the customer panel uses
  const { view: creditView, retryCredit } = useCounterCustomerCredit(
    customer && !customer.isWalkIn ? customer.id : null,
  );
  const partSplit = partPaySplit({
    method: resolveTender(method, checkNotReceived).method,
    isWalkIn: walkInBuyer,
    total: payTotal,
    tendered: tenderedNum,
  }); // S4: "Pay $X now · $Y goes on account" while an identified customer's tender is short
  // SA-1219: nothing tendered in cash by a named customer is On account (the shared intent), said under the total
  // W-1459 / B1468: a card or check amount over the total is said while typed and keeps Complete off (no money math changes)
  const overTotalProblem = partPayOverTotalProblem({
    method: resolveTender(method, checkNotReceived).method,
    isWalkIn: walkInBuyer,
    tendered,
    total: payTotal,
  });
  const putOnAccount =
    tenderIntent({
      method: resolveTender(method, checkNotReceived).method,
      isWalkIn: walkInBuyer,
      total: payTotal,
      tendered: tenderedNum,
    }) === "ON_ACCOUNT" &&
    resolveTender(method, checkNotReceived).method === "CASH" &&
    tenderTextProblem(tendered) === null;

  const {
    data: customersData,
    isFetching: customersFetching,
    heldMatches,
    pending: customersPending,
  } = useSellableCustomers({ search: customerSearch.trim() || undefined }, { withSuspended: true });
  const matches = customerSearch.trim() ? (customersData?.data ?? []).slice(0, 6) : [];
  const customersAnswered = customersData !== undefined && !customersFetching && !customersPending;
  // SA-1071 C3: Enter before a typed search has answered picks nothing and says so.
  const [stillSearching, setStillSearching] = React.useState(false);
  React.useEffect(() => {
    if (customersAnswered || !customerSearch.trim()) setStillSearching(false);
  }, [customersAnswered, customerSearch]);
  // SA-1071 C3: the named customer that "Use Walk-in customer" replaced, kept for one Undo. It lives only while the sale is a
  // walk-in: any pick, a new sale or a restore ends it.
  const [walkInUndo, setWalkInUndo] = React.useState<PickedCustomer | null>(null);
  React.useEffect(() => {
    if (customer !== null || buyerChoice.kind !== "walk-in") setWalkInUndo(null);
  }, [customer, buyerChoice.kind]);
  const pickCustomer = (c: PickedCustomer) => {
    if (lineLocked || saleInFlight()) return;
    setCustomer(c);
    if (kindOfPick(c) === "walk-in") buyerChoice.chooseWalkIn();
    else buyerChoice.chooseCustomer();
    setCustomerSearch("");
    refocus();
  };
  const customerListbox = useCustomerListbox(
    matches as PickedCustomer[],
    customerSearch,
    pickCustomer,
  );
  const door = useNewCustomerDoor(pickCustomer, shipIntent, () => customerFindRef.current);

  // The fulfilment pre-selection for "Ship this order instead": the customer's own path first, then the staff default.
  const shipPreselected = preselectFulfilment(customer?.fulfillPath, gate.capability) === "SHIP";

  // POS-2: a customer pick (or a revert to walk-in) re-prices the cart for them; Pay waits on the lookup. Display only.
  // SA-748: a resumed parked cart bumps `repriceEpoch` so its lines are re-priced for display even when the customer is unchanged.
  const [repriceEpoch, setRepriceEpoch] = React.useState(0);
  const reprice = useCounterReprice({
    customer,
    lines,
    setLines,
    locked: lineLocked,
    epoch: repriceEpoch,
  });
  const repriceBlockedRef = React.useRef(false);
  repriceBlockedRef.current = reprice.blocked;

  // The latest cart, kept current between renders so an add can be judged at once (a scan queue lands several in a row).
  const linesRef = React.useRef(lines);
  linesRef.current = lines;
  // An add past the per-line cap leaves the cart as it was (addScannedProduct returns the same array), says why once, and
  // returns false so the scan confirmation does not claim "Added".
  // SA-1071 K3: what the latest add did, so the camera's Undo can take that one read back.
  const [lastRead, setLastRead] = React.useState<LastRead | null>(null);
  /** Null when the add was refused. Only a scan keeps the read: a quick key isn't a read to undo. */
  const addCapped = (
    product: any,
    level: SellLevel,
    n: number,
  ): { read: LastRead | null } | null => {
    const prev = linesRef.current;
    const next = addScannedProduct(
      prev,
      product,
      level,
      n,
      reprice.tierFor(product.id),
      reprice.layerOf(product.id),
      reprice.rememberedOf(product.id),
    );
    if (next === prev) {
      setError(QTY_TOO_LARGE_COPY);
      return null;
    }
    linesRef.current = next;
    setLines(next);
    const hit = next.find((l) => l.productId === product.id);
    return {
      read: hit
        ? {
            tempId: hit.tempId,
            created: !prev.some((l) => l.productId === product.id),
            n,
            level,
            qtyAfter: hit.qty,
          }
        : null,
    };
  };

  // The ONE add path: a scan, a picker click and a quick-key tap all land a product through here.
  const addProduct = (product: any, level: SellLevel, n: number) => {
    if (addCapped(product, level, n)) setLastRead(null);
  };

  // B1206-B1208: every scan joins one FIFO queue resolved through the shared exact-code ladder (see useCounterSaleScan).
  const scan = useCounterSaleScan({
    locked: lineLocked,
    refocus,
    add: (product, level, n) => {
      scanCueArmedRef.current = true;
      const added = addCapped(product, level, n);
      if (added) setLastRead(added.read);
      return added !== null;
    },
  });

  // A scan that lands on a line already in the cart says so (a new line is its own signal): "Cola · now 2".
  const [scanCue, setScanCue] = React.useState<string | null>(null);
  const scanCueArmedRef = React.useRef(false);
  const prevLinesRef = React.useRef<SaleLine[]>(lines);
  const scanCueTimerRef = React.useRef<number | null>(null);
  // The cue's timer lives in a ref: a later line change must not cancel it (the cue would stick with stale text).
  React.useEffect(
    () => () => {
      if (scanCueTimerRef.current !== null) window.clearTimeout(scanCueTimerRef.current);
    },
    [],
  );
  React.useEffect(() => {
    const before = prevLinesRef.current;
    prevLinesRef.current = lines;
    if (!scanCueArmedRef.current) return;
    scanCueArmedRef.current = false;
    const grown = lines.find((l) => {
      const was = before.find((b) => b.tempId === l.tempId);
      return !!was && was.qty !== l.qty;
    });
    if (!grown) return;
    setScanCue(`${grown.name} · now ${lineQtyLabel(grown).replace(/^× /, "")}`);
    if (scanCueTimerRef.current !== null) window.clearTimeout(scanCueTimerRef.current);
    scanCueTimerRef.current = window.setTimeout(() => {
      scanCueTimerRef.current = null;
      setScanCue(null);
    }, 2500);
  }, [lines]);

  // The scan field is disabled during the POST: hand focus back when the POST ends without a receipt.
  const wasPendingRef = React.useRef(false);
  React.useEffect(() => {
    if (wasPendingRef.current && !salePosting && !receipt && !locked) refocus();
    wasPendingRef.current = salePosting;
  }, [salePosting, receipt, locked, refocus]);

  const scanBusy = scan.waiting > 0;
  const scanBusyRef = React.useRef(false);
  scanBusyRef.current = scanBusy;
  awaitingCustomerRef.current = shipIntent && customer === null && lines.length > 0;

  const openBuilderToShip = () =>
    router.push(`/orders?action=new&ship=1${shipPreselected ? "&preselect=SHIP" : ""}`);

  const onShipClick = () => {
    if (locked || saleInFlight()) return; // never both rung up AND parked
    setShipFailed(false);
    if (lines.length === 0 && !scanBusy) {
      openBuilderToShip(); // nothing to carry over: the old hand-off to a blank builder
      return;
    }
    if (customer === null) {
      awaitingCustomerRef.current = lines.length > 0;
      focusCustomerFind();
    }
    setShipIntent(true);
  };

  // Parks the cart + customer as an ORDER draft (fulfillPath SHIP) and resumes it in the builder. The cart is cleared only
  // once the draft exists; a failed save leaves the sale exactly as it was.
  const runShip = async (to: PickedCustomer, cart: SaleLine[]) => {
    if (shipRunningRef.current || saleInFlight()) return;
    shipRunningRef.current = true;
    try {
      const draft = await createDraft.mutateAsync(counterShipDraftInput(cart, to));
      if (!draft?.id) throw new Error("draft has no id");
      if (!mountedRef.current) return; // the clerk left the counter meanwhile: the draft stays parked, no navigation
      setShipIntent(false);
      liveCart.discard(); // the cart now lives in the draft: its stored copy must not outlive this screen
      resetSale();
      router.push(`/orders?resumeDraft=${encodeURIComponent(draft.id)}`);
    } catch {
      setShipIntent(false);
      setShipFailed(true);
      refocus();
    } finally {
      shipRunningRef.current = false;
    }
  };

  React.useEffect(() => {
    if (!shipIntent || locked || scanBusy || reprice.blocked || shipRunningRef.current) return;
    if (createSale.isPending || submittingRef.current || receipt) return;
    if (lines.length === 0) {
      setShipIntent(false); // the cart emptied while we waited: nothing to hand over
      return;
    }
    if (customer === null) return; // waiting for the pick
    void runShip(customer, lines);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shipIntent, locked, scanBusy, reprice.blocked, customer, lines, createSale.isPending]);

  // R7b 1.2 (a): Enter in an EMPTY scan box with lines in the cart moves to the payment (a scanner never sends an empty Enter).
  const tenderRef = React.useRef<HTMLInputElement>(null);
  // SA-1067 M2b: Enter in Amount tendered completes the sale only when the figure is plausible money; a tender a bill or
  // more over the total (a scanner's code) arms first. The key names what a second Enter would complete. Amount paying
  // now needs none: an amount over the total is already refused there, so it can't post.
  const tenderKey = JSON.stringify([method, tendered, payTotal]);
  const tenderEnter = useArmedEnter(tenderKey); // any change of method, figure or total ends the arm (A-2)
  const onTenderEnter = () =>
    tenderEnter.press(
      // SA-1232: an empty tender that would go on account needs the deliberate second Enter too (a habitual double Enter
      // must not book cash already taken as owed)
      tenderNeedsSecondEnter(payTotal, tenderedNum) || putOnAccount,
      () => void completeSale(false),
    );
  // The ONE place the payment area takes focus (Enter in an empty scan box, and the tender radiogroup's arrow keys).
  const focusPaymentControl = (el: HTMLElement | null | undefined) => el?.focus();
  // W-709 (538 F24): a short cash tender takes the cashier to the fix. Bumped when complete() refuses with TENDER_SHORT; the
  // effect below runs after that render (and after a pointer Complete's own refocus of the scan box), scrolls Amount
  // tendered into view (nearest edge; Exact sits beside it) and focuses it through focusPaymentControl.
  // A counter, not the error text: a second Complete with the same short tender repeats the same copy and must move focus too.
  const [tenderFix, setTenderFix] = React.useState(0);
  React.useEffect(() => {
    if (tenderFix === 0) return;
    const el = tenderRef.current;
    if (!el) return;
    el.scrollIntoView?.({ block: "nearest" });
    focusPaymentControl(el); // the ONE owner of payment focus (counter-focus.structure.test.ts)
  }, [tenderFix]);
  const focusPayment = () =>
    focusPaymentControl(
      method === "CASH" && tenderRef.current
        ? tenderRef.current
        : document.querySelector<HTMLButtonElement>(
            '[data-testid="counter-checkout-actions"] button',
          ),
    );
  // R7b 1.2 (b): the tender methods are a WAI-ARIA radiogroup: Left/Right (and Up/Down) move to the next enabled method.
  // The radiogroup always has ONE tab stop: the checked method, or the first enabled one when the checked one is disabled.
  const tenderOptions = paymentMethodOptions(isWalkIn, defaultTender);
  const tabStopMethod = (
    tenderOptions.find((m) => m.method === method && !m.disabled) ??
    tenderOptions.find((m) => !m.disabled)
  )?.method;
  const onTenderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const dir =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? -1
          : 0;
    if (!dir || locked) return;
    const options = tenderOptions.filter((m) => !m.disabled);
    // movement starts from the tab stop (the checked method, or the first enabled one when that is disabled), wrapping
    const at = Math.max(
      0,
      options.findIndex((m) => m.method === tabStopMethod),
    );
    const next = options[(at + dir + options.length) % options.length];
    if (!next) return;
    e.preventDefault();
    chooseMethod(next.method);
    focusPaymentControl(
      e.currentTarget.querySelector<HTMLButtonElement>(`[data-method="${next.method}"]`),
    );
  };

  // R7b 1.3: the tender(s) the sale will be paid with, as a list (split tender will add entries; today it holds one).
  const barTenders: { method: CounterSalePaymentMethod; text: string }[] = [
    {
      method,
      text:
        method === "CASH"
          ? tenderedNum > 0
            ? `Cash · tendered ${money(roundMoney(tenderedNum))}`
            : "Cash"
          : method === "CHECK"
            ? reference.trim()
              ? `Check #${reference.trim()}`
              : "Check"
            : method === "CARD"
              ? "Card"
              : "On account",
    },
  ];
  const paymentRef = React.useRef<HTMLElement | null>(null);
  // SA-1071 K2: below md the bar names the tender only while the Payment section itself is out of sight.
  const [paymentEl, setPaymentEl] = React.useState<HTMLElement | null>(null);
  const paymentOffScreen = useElementOffScreen(paymentEl, barHeight);
  const bringPaymentIntoView = () => {
    const section = paymentRef.current;
    if (!section) return;
    section.scrollIntoView?.({ block: "start" });
    // the tab-stop radio: the checked one, or the first enabled one when the checked method is disabled
    focusPaymentControl(section.querySelector<HTMLElement>('[role="radio"][tabindex="0"]'));
  };

  // B1373: the quantity field the clerk typed in since it took focus (Tab out of it re-arms the scan box)
  const typedQtyRef = React.useRef<HTMLInputElement | null>(null);
  // A scanner may end a read with CR+LF (or a double Enter): the empty Enter only counts after a human pause.
  const lastScanActivityRef = React.useRef(Number.NEGATIVE_INFINITY);
  // W-852: the live match list under the scan field; a row (click, or Enter on the highlighted one) lands through scan.pick.
  const pickLive = (product: any) => {
    lastScanActivityRef.current = performance.now();
    if (lineLocked || saleInFlight()) return;
    if (isFamilyProduct(product)) return; // a family is a header, never a line (a family with no live variants can show)
    setScanText("");
    scan.pick(product);
    refocus();
  };
  const newItem = useCounterNewItem({
    allowed: mayEditPrices && !lineLocked,
    add: addProduct,
    refocus,
    onAdded: () => {
      scan.dismissMessage();
      setScanText("");
    },
  });
  const addedIds = React.useMemo(() => new Set(lines.map((l) => l.productId)), [lines]);
  const live = useCounterLiveMatches({
    text: scanText,
    enabled: !lineLocked,
    onPick: pickLive,
    // a read-only session gets no create row (the old empty-state button was a WriteButton)
    onCreate: readOnlyGate.readOnly ? undefined : newItem.open,
    addedIds,
  });
  // W-1186: an unknown scan opens the New product window straight away, barcode filled in (the regular order does the same);
  // a buzz on phones that have one. A clerk who cannot set prices keeps the miss line (newItem.open is undefined for them).
  const missCodeNow = scan.missCode;
  React.useEffect(() => {
    if (!missCodeNow || !newItem.open) return;
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function")
      navigator.vibrate(200);
    newItem.open(missCodeNow, scan.missCamera ? "camera" : "scanBox");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missCodeNow]);
  // The ONE typed-scan entry: the scan box's Enter and a scan the date picker caught (W-1188: made while it is open, kept) both
  // come through here.
  function submitScanText(text: string) {
    lastScanActivityRef.current = performance.now();
    if (lineLocked || saleInFlight()) return; // frozen while the sale POST is in flight: a mid-POST scan would miss the sale
    if (scanPauseHeld()) {
      setScanText(""); // a window has the scan, and the box is cleared so the next scan doesn't join onto this one
      return;
    }
    setScanText("");
    setCameraOffNote(false);
    scan.submit(text);
  }
  submitScanRef.current = submitScanText;
  typingFrozenRef.current = () => lineLocked || saleInFlight();
  keystrokeRef.current = () => scan.dismissMessage();
  function onScanSubmit(e: React.FormEvent) {
    e.preventDefault();
    submitScanText(scanText);
  }
  // SA-1059: a code the camera decoded. The same guard as onScanSubmit (a mid-POST scan would miss the sale), and the same
  // activity stamp (a scanner's trailing Enter must not read as a human pause). A receipt is not a sale to add to either.
  const onCameraCode = (code: string) => {
    lastScanActivityRef.current = performance.now();
    if (receipt || lineLocked || saleInFlight()) return;
    scan.submitCamera(code);
  };
  // The tap that opens the strip is what grants the camera and unlocks the sound; it also takes the cursor out of the scan
  // field, so a keyboard that is already up goes down. The strip is open or closed by the clerk only.
  // SA-1071 K4: closing the camera says what happened; the line clears at the next scan or when the camera opens.
  const [cameraOffNote, setCameraOffNote] = React.useState(false);
  const toggleCamera = () => {
    if (!cameraOpen) {
      unlockScanCue();
      scanRef.current?.blur();
    }
    setCameraOffNote(cameraOpen);
    setCameraOpen((o) => !o);
  };
  // MUST 10: below md the floating checkout bar covers the bottom of the scroller (`#main-content`, under the shell's header), and
  // the strip opens in normal flow wherever the scan bar happens to be, so it could open behind that bar with the field, the
  // button and the cart pushed out of reach. Opening scrolls the scroller until the sticky scan bar rests at its top: the strip,
  // the field, the button and the feedback show, with the cart lines under them and above the checkout bar. A short page cannot
  // scroll that far, so a spacer (in flow, just above the checkout bar, so the bar stays the last thing in the scroll) adds the
  // room that is missing while the strip is open. A bar already stuck at the top is already there: nothing moves. From md up the
  // bar is not floating and none of this applies. Coming back from a receipt (the sale view, strip included, was gone) is an
  // opening again; a cart that grows or shrinks only refits the room, it never moves the page under the clerk's hand.
  // SA-1066 F44: closing the strip puts the scroller back where it was when the strip opened, so the clerk lands on the customer
  // line again instead of mid-page. Leaving the till (unmount) restores nothing: the next page owns the scroller.
  const leavingRef = React.useRef(false);
  React.useLayoutEffect(() => {
    leavingRef.current = false;
    return () => {
      leavingRef.current = true;
    };
  }, []);
  React.useLayoutEffect(() => {
    if (!cameraOpen || !touchFirst || receipt || isMdUp()) return;
    const main = document.getElementById("main-content");
    const bar = scanBarRef.current;
    const room = cameraRoomRef.current;
    if (!main || !bar) return;
    const scrollTopBefore = main.scrollTop;
    const target = fitCameraRoom(main, bar, room);
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    main.scrollTo?.({ top: target, behavior: reduced ? "auto" : "smooth" });
    return () => {
      if (room) room.style.height = "0px";
      if (!leavingRef.current) main.scrollTo?.({ top: scrollTopBefore, behavior: "auto" });
    };
  }, [cameraOpen, touchFirst, receipt]);
  const lineCount = lines.length;
  React.useLayoutEffect(() => {
    if (!cameraOpen || !touchFirst || receipt || isMdUp()) return;
    const main = document.getElementById("main-content");
    const bar = scanBarRef.current;
    if (main && bar) fitCameraRoom(main, bar, cameraRoomRef.current);
  }, [cameraOpen, touchFirst, receipt, lineCount]);
  // MUST 3: the camera runs only while a scan could land. The strip stays mounted through a pause so its engine state survives.
  const cameraEnabled = cameraOpen && !receipt && !lineLocked && !scan.picker && !scan.failed;
  // A receipt unmounts the strip, so nothing there can stop the engine's clock: the screen does. The first accepted frame of the
  // next sale starts it, so an item still in front of the lens when the clerk taps New sale is the same item, not a new scan.
  React.useEffect(() => {
    if (receipt) cameraEngine.clock.block();
  }, [receipt, cameraEngine]);

  const stepItem = (tempId: string, unit: StepUnit, dir: 1 | -1) => {
    if (lineLocked || saleInFlight()) return;
    setError((e) => (e === QTY_TOO_LARGE_COPY ? "" : e));
    setLines((prev) => prev.map((l) => (l.tempId === tempId ? stepLine(l, unit, dir) : l)));
    refocus();
  };

  // POS-3: a removed line is held (LINE_UNDO_MS, CQ-27) in ONE slot (a newer removal makes the older one final). Undo puts it
  // back at its index, or merges it into the same product if that was re-scanned meanwhile. Pay uses `lines`, which never has it.
  const { undo, hold: holdRemoved, drop: dropUndo, bar: undoBar } = useCounterLineUndo(refocus);

  const removeLine = (tempId: string) => {
    if (lineLocked || saleInFlight()) return;
    const taken = takeLine(lines, tempId);
    if (!taken) return;
    setLines(taken.lines);
    holdRemoved(taken.removed);
    refocus();
  };

  // SA-1071 K3: the camera's Undo takes the latest read back by the builder's rule (`undoScan`): the line goes only when that
  // read made it and nothing has changed it since; otherwise the quantity steps down by what the read added.
  const undoRead = () => {
    const read = lastRead;
    if (!read || lineLocked || saleInFlight()) return;
    setLastRead(null);
    const line = linesRef.current.find((l) => l.tempId === read.tempId);
    if (!line) return;
    if (scanCueTimerRef.current !== null) window.clearTimeout(scanCueTimerRef.current);
    scanCueTimerRef.current = null;
    setScanCue(null);
    if (read.created && line.qty === read.qtyAfter) {
      setLines((prev) => prev.filter((l) => l.tempId !== read.tempId));
    } else {
      const unit: StepUnit = read.level === "BOX" && (line.unitsPerBox ?? 0) > 1 ? "box" : "piece";
      setLines((prev) =>
        prev.map((l) => {
          if (l.tempId !== read.tempId) return l;
          let stepped = l;
          for (let i = 0; i < read.n; i += 1) stepped = stepLine(stepped, unit, -1);
          return stepped;
        }),
      );
    }
    refocus();
  };

  const undoRemove = () => {
    if (!undo || lineLocked || saleInFlight()) return;
    // A customer pick may have re-priced the cart while the line sat in the undo window: price it for them too (an edited price is kept).
    setLines(
      (prev) =>
        repriceLines(
          restoreLine(prev, undo),
          reprice.tierFor,
          reprice.layerOf,
          reprice.rememberedOf,
        ).lines,
    );
    dropUndo();
    refocus();
  };

  // A TYPED quantity (steppers stay): the same normalized split a stepper makes; a refused value changes nothing.
  const typeQty = (tempId: string, typed: TypedQty): boolean => {
    if (lineLocked || saleInFlight()) return false;
    // the row words its own refusal; the till-level cap line would be a second copy of it
    setError((e) => (e === QTY_TOO_LARGE_COPY ? "" : e));
    const cur = lines.find((l) => l.tempId === tempId);
    if (!cur || !setLineQty(cur, typed)) return false;
    setLines((prev) => prev.map((l) => (l.tempId === tempId ? (setLineQty(l, typed) ?? l) : l)));
    return true;
  };

  const noteLine = (tempId: string, note: string) => {
    if (lineLocked || saleInFlight()) return;
    setLines((prev) => setLineNote(prev, tempId, note));
  };

  // POS-5: an edited price only replaces `override` / `unitPrice` on that line; it never touches the sale, payment, lock
  // or idempotency state and never sends a request. Closing the dialog hands focus back to the scan field (onPriceClosed).
  const editPrice = (tempId: string, edit: CounterPriceEdit) => {
    if (lineLocked || saleInFlight()) return;
    setLines((prev) => applyPriceEdit(prev, tempId, edit));
  };
  const resetPrice = (tempId: string) => {
    if (lineLocked || saleInFlight()) return;
    setLines((prev) => resetPriceEdit(prev, tempId));
    refocus();
  };

  function resetSale() {
    dropUndo();
    ret.discard();
    setLastSale(null);
    setCustomer(null);
    buyerChoice.reset();
    setCustomerSearch("");
    setLines([]);
    setScanText("");
    setLastRead(null);
    setWalkInUndo(null);
    setCameraOffNote(false);
    scan.reset();
    resetTenderDefault();
    setMethod("CASH");
    setTendered("");
    setReference("");
    setCheckDate("");
    setOrderDate("");
    setError("");
    setReceipt(null);
    setEnteredTender(null);
    attemptRef.current = null;
    offlineKeyRef.current = null;
    clearHeldAttempt(heldKey);
    liveCart.endSend();
    setOutcomeUnknown(false);
    setHeldCorrupt(false);
    setLookupFailed(false);
    setShipIntent(false);
    setShipFailed(false);
    awaitingCustomerRef.current = false;
    refocus();
  }

  // SA-748: a resumed parked cart replaces the screen's cart, customer, method, tendered and reference (the same state a
  // finished sale resets); the lines are then re-priced for display. No sale key exists yet: it is minted at Complete.
  function restoreParked(p: ParkedCartPayload) {
    resetSale();
    setLines(p.lines as SaleLine[]);
    setCustomer(p.customer as PickedCustomer | null);
    buyerChoice.restore(p.customer as PickedCustomer | null, p.walkIn === true);
    decideTender(); // after resetSale: a resumed parked sale keeps the tender it was parked with
    setMethod(p.method as CounterSalePaymentMethod);
    setTendered(p.tendered);
    setReference(p.reference);
    setCheckDate(p.checkDate ?? "");
    setOrderDate(p.orderDate ?? "");
    setRepriceEpoch((n) => n + 1);
  }

  // Sends one attempt. A 2xx releases the key. A FIRST attempt's refusal that proves nothing was written releases it too.
  // Anything else, and ANY failure once an attempt is already unknown (the first try may have committed), keeps the key and
  // locks the sale as "outcome unknown".
  const send = async (attempt: {
    key: string;
    dto: CounterSaleRequest;
    next: boolean;
    unknown: boolean;
  }): Promise<CounterSaleResponse | null> => {
    setLookupFailed(false);
    // CQ-29: read BEFORE the request leaves: a browser already offline cannot have delivered it.
    const offlineAtSend = typeof navigator !== "undefined" && navigator.onLine === false;
    setSending(true); // from here to the answer the cart is frozen (a validation refusal never reaches this point)
    liveCart.beginSend(); // the stored cart goes NOW, before the POST can leave: a refresh mid-send must not bring it back
    try {
      const sent = await createSale.mutateAsync({ dto: attempt.dto, idempotencyKey: attempt.key });
      // The method the cashier chose, if the server's answer does not echo it (captured before the screen resets).
      const res = { ...sent, method: sent.method ?? attempt.dto.payment.method };
      // SA-998: the server's own sweep left less due than the screen's read said (a note changed in between): re-read the credit.
      if (isPartPayExceedsTotal(res)) void retryCredit();
      attemptRef.current = null;
      offlineKeyRef.current = null;
      clearHeldAttempt(heldKey);
      setOutcomeUnknown(false);
      if (attempt.dto.inlineReturn) ret.settled();
      return res;
    } catch (err) {
      const finalCopy = finalCounterSaleCopy(err);
      if (rw.handle(err, () => void completeSale(attempt.next))) {
        // Row 510: a warning (or a driver's block) wrote nothing. Keep the key for the re-ring with the ack, unfreeze the cart.
        offlineKeyRef.current = attempt.key;
        attemptRef.current = null;
        clearHeldAttempt(heldKey);
        setOutcomeUnknown(false);
        liveCart.endSend();
      } else if (finalCopy) {
        // FINAL (even for an unknown attempt): voided or changed after it was rung. Drop the key, unlock, never retry.
        if (attempt.dto.inlineReturn) ret.refused(err);
        attemptRef.current = null;
        clearHeldAttempt(heldKey);
        setOutcomeUnknown(false);
        setError(finalCopy);
        liveCart.endSend();
      } else if (!attempt.unknown && isNotSentOffline(err, offlineAtSend)) {
        // CQ-29: offline, so nothing was sent. Say so, unfreeze the form, and keep the key for the retry.
        offlineKeyRef.current = attempt.key;
        attemptRef.current = null;
        clearHeldAttempt(heldKey);
        setOutcomeUnknown(false);
        setError(COUNTER_OFFLINE_COPY);
        liveCart.endSend();
      } else if (!attempt.unknown && isDefinitiveCounterSaleRefusal(err)) {
        if (attempt.dto.inlineReturn) ret.refused(err);
        attemptRef.current = null;
        clearHeldAttempt(heldKey);
        setOutcomeUnknown(false);
        // FIXED copy, never the server message; a walk-in sale has no customer record to fix a license on
        setError(
          counterSaleErrorCopy(err, {
            walkIn: attempt.dto.walkIn === true,
            orderDate: attempt.dto.orderDate,
          }),
        );
        liveCart.endSend();
      } else {
        attempt.unknown = true;
        writeHeldAttempt(heldKey, {
          key: attempt.key,
          dto: attempt.dto,
          next: attempt.next,
          estimate: estimateRef.current,
          lines,
          customer,
          method,
          tendered,
          reference,
          checkDate,
        });
        // A tender refused for a CLOSED DAY leaves the sale saved but unpaid: say so (the banner below is the generic one).
        // A refusal the till owns (its global toast is silenced) says its own copy too, or the clerk would see nothing.
        setError(
          isCounterSaleDayClosed(err) || isCounterSaleHandledError(err)
            ? counterSaleErrorCopy(err, { orderDate: attempt.dto.orderDate })
            : "",
        );
        setRecordedHref(keptSaleHref(err));
        setOutcomeUnknown(true);
      }
      return null;
    } finally {
      setSending(false);
    }
  };

  const complete = async (next: boolean): Promise<CounterSaleResponse | null> => {
    setError("");
    if (attemptRef.current) return send(attemptRef.current); // an unknown outcome: the SAME body, the SAME key
    if (lines.length === 0) {
      setError("Add at least one item.");
      return null;
    }
    // A regulated line's deposit / excise comes from the categories list: until it has loaded the total is short by
    // exactly that, so the sale waits rather than tender against a figure the server will refuse (CQ-01 / CQ-28).
    if (!categoriesLoaded && lines.some((l) => l.trackedCategoryId)) {
      setError("Still loading the regulated charges. Try again in a moment.");
      return null;
    }
    // POS-5: the shared rule (decideStaffOverride) says a special-price customer's edited line needs a reason: no POST.
    const unreasoned = lineNeedingReason(lines, reprice.tierFor);
    if (unreasoned) {
      setError(
        `Add a reason for ${unreasoned.name}. ${customer?.businessName ?? "This customer"} has a special price on it.`,
      );
      return null;
    }
    // W-863: the return is quoted BEFORE Complete (a blocked one says why); the key pair is minted here, once per attempt.
    const inlineReturn = customer ? ret.prepare(customer.id) : undefined;
    if (inlineReturn === null) return null;
    const resolved = resolveTender(method, checkNotReceived);
    // SA-1219: text in Amount tendered that is not money says so, instead of "Enter at least $X"
    const unreadable =
      resolved.method === "CASH" && !walkInBuyer ? tenderTextProblem(tendered) : null;
    if (unreadable) {
      setError(unreadable);
      setTenderFix((n) => n + 1);
      return null;
    }
    const tender: typeof resolved = putOnAccount ? { method: "ON_ACCOUNT" } : resolved;
    const partPayProblem = partPayAmountProblem({
      method: tender.method,
      isWalkIn: walkInBuyer,
      tendered,
      total: payTotal,
      autoApplyCredit:
        creditView.autoApplyCredit.state === "ready"
          ? creditView.autoApplyCredit.value
          : creditView.autoApplyCredit.state === "failed"
            ? "failed"
            : null,
    });
    if (partPayProblem) {
      // the over-total line is already live under the field (role=alert); a second copy in the bar would announce twice
      if (!isPartPayOverTotalCopy(partPayProblem)) setError(partPayProblem);
      setTenderFix((n) => n + 1); // focus the Amount paying now field
      return null;
    }
    const problem = validatePayment({
      method: tender.method,
      total: payTotal,
      tendered: tenderedNum,
      reference,
      isWalkIn: walkInBuyer,
    });
    if (problem) {
      // B1181: On account is refused for a walk-in, so it can no longer be the checked tender (its radio is disabled): fall
      // back to Cash with a clean amount and reference. The cart and the refusal copy stay.
      if (problem === "WALK_IN_ON_ACCOUNT") {
        setCheckNotReceived(false);
        setMethod("CASH");
        setTendered("");
        setReference("");
        setCheckDate("");
      }
      setError(paymentProblemCopy(problem, payTotal));
      if (problem === "TENDER_SHORT") setTenderFix((n) => n + 1);
      return null;
    }
    // The day is read NOW, not when the screen was drawn: a till left idle across the business's midnight dates the check,
    // and judges a post-dated one, against the new day.
    const submitToday = businessToday();
    const submitCheckDate = checkDate || submitToday;
    // R8: a dated sale is judged against the business's day; while that day is unknown Complete waits (clearing the date frees it)
    if (orderDateSet && zoneStatus !== "ready") {
      setError(
        zoneStatus === "loading"
          ? COUNTER_CHECK_ZONE_LOADING_COPY
          : COUNTER_ORDER_DATE_ZONE_FAILED_COPY,
      );
      return null;
    }
    if (
      tender.method === "CHECK" &&
      (zoneStatus !== "ready" || isPostdatedCheck(submitCheckDate, submitToday))
    ) {
      setError(
        zoneStatus === "loading"
          ? COUNTER_CHECK_ZONE_LOADING_COPY
          : zoneStatus === "failed"
            ? COUNTER_CHECK_ZONE_FAILED_COPY
            : COUNTER_CHECK_POSTDATED_COPY,
      );
      return null;
    }
    const tenderAmount = roundMoney(tenderedNum);
    // Row 510: the ack (once, from "Sell anyway") rides IN the attempt's body, so a resend of an unknown outcome repeats it.
    const dto: CounterSaleRequest = rw.attach({
      ...(customer ? { customerId: customer.id } : { walkIn: true }),
      items: lines.map(toSaleItem),
      payment: {
        ...tender,
        ...counterPaymentAmount({
          method: tender.method,
          isWalkIn: walkInBuyer,
          total: payTotal,
          tendered: tenderedNum,
        }),
        // SA-1026: "Check not received yet" is On account (no number); W-889: only a Check in hand carries its number,
        // so one typed and then abandoned never rides along with another tender
        ...(tender.method === "CHECK" && reference.trim() ? { reference: reference.trim() } : {}),
        ...(tender.method === "CHECK" && submitCheckDate ? { checkDate: submitCheckDate } : {}),
      },
      ...(inlineReturn ? { inlineReturn } : {}),
      // Seen is sent: a day equal to today reads (and sends) as Today; while today is unknown the chip shows the set day
      ...(dateIfNotToday(orderDateSet, submitToday) ? { orderDate: orderDateSet } : {}),
    } as CounterSaleRequest);
    dropUndo(); // the sale is going out: a removed line can no longer come back
    attemptRef.current = {
      key: offlineKeyRef.current ?? newIdempotencyKey(),
      dto,
      next,
      unknown: false,
    };
    estimateRef.current = {
      total: totals.total,
      change: tender.method === "CASH" ? changeDue(payTotal, tenderAmount) : 0,
    };
    return send(attemptRef.current);
  };

  // A sale the server confirmed: print once, then the receipt (or, for "next", a fresh sale when nothing needs the clerk's eyes).
  const finishSale = (res: CounterSaleResponse, next: boolean) => {
    // "Complete & next sale" never hides an unpaid sale: payment not recorded or a balance still due keeps the receipt
    // (whose own "New sale" starts the next one). The same holds when the server's total or change is not what the screen
    // showed the clerk (a credit auto-applied, a re-priced line): the receipt, with the SERVER's figures, shows first.
    const unpaid = res.paymentRecorded === false || res.balanceDue > 0;
    const shown = estimateRef.current;
    const figuresDiffer =
      roundMoney(res.total) !== roundMoney(shown.total) ||
      roundMoney(res.change ?? 0) !== roundMoney(shown.change);
    const startFresh = next && !unpaid && !figuresDiffer;
    if (autoPrint) {
      // D6: the RECEIPT is rendered first, then printed once (the effect below), and only then does "next" reset.
      printAfterRenderRef.current = { reset: startFresh, note: lastSaleNoteFrom(res) };
      setReceipt(res);
    } else if (startFresh) {
      resetSale();
      setLastSale(lastSaleNoteFrom(res)); // CQ-17: after the reset, so the fresh sale names the one just finished
    } else setReceipt(res);
  };

  // S5: why Complete is off (linked from both buttons), next to the read-only hint when that shows too
  const completeDescribedBy =
    [
      readOnlyGate.readOnly ? readOnlyGate.hintId : null,
      buyerChoice.chosen ? null : "counter-buyer-reason",
    ]
      .filter(Boolean)
      .join(" ") || undefined;

  const completeSale = async (next: boolean, retry = false) => {
    if (submittingRef.current) return; // a double Enter / click is one sale
    if (parkBusyRef.current) return; // a park / resume request is still running
    if (!buyerChoice.chosen && !attemptRef.current) {
      setError(BUYER_REASON_COPY); // S5: the Enter key in the tender field gets the same answer as the disabled buttons
      return;
    }
    if (shipRunningRef.current || createDraft.isPending) return; // a ship hand-off is saving this cart
    // A scan still resolving (or waiting on Retry / the picker) is not on the cart yet: never post without it.
    if (!retry && (scanBusyRef.current || repriceBlockedRef.current)) return;
    submittingRef.current = true;
    try {
      if (retry) next = attemptRef.current?.next ?? next; // "Try again" finishes the sale the way it was started
      const res = await complete(next);
      if (!res) return;
      finishSale(res, next);
    } finally {
      submittingRef.current = false;
    }
  };

  // "Check sale status": ask the server whether a sale exists under the held key (with the method THIS attempt rang). A sale
  // shows its receipt; a 404 COUNTER_SALE_NOT_FOUND unlocks the cart (the next submit then mints a new key); a 409
  // COUNTER_SALE_INCOMPLETE (half-written) re-sends the SAME attempt once, like "Try again"; every other answer keeps the lock.
  const checkSaleStatus = async () => {
    const attempt = attemptRef.current;
    if (!attempt || submittingRef.current) return;
    submittingRef.current = true;
    setLookupFailed(false);
    let resend = false;
    try {
      resend = await lookupAndSettle(attempt);
    } finally {
      submittingRef.current = false;
    }
    if (resend) await completeSale(false, true); // once, through the same path as "Try again"
  };

  // One lookup. Resolves true when the sale is half-written (COUNTER_SALE_INCOMPLETE) and must be re-POSTed.
  const lookupAndSettle = async (
    attempt: NonNullable<typeof attemptRef.current>,
  ): Promise<boolean> => {
    let res: CounterSaleResponse;
    try {
      res = await lookupSale.mutateAsync({
        idempotencyKey: attempt.key,
        method: attempt.dto.payment.method,
      });
    } catch (err) {
      const finalCopy = finalCounterSaleCopy(err);
      if (finalCopy) {
        // FINAL: voided or changed after it was rung. Unlock, drop the key, show the one copy, and NEVER re-POST.
        attemptRef.current = null;
        clearHeldAttempt(heldKey);
        setOutcomeUnknown(false);
        setError(finalCopy);
        refocus();
      } else if (isCounterSaleNotFound(err)) {
        attemptRef.current = null;
        clearHeldAttempt(heldKey);
        setOutcomeUnknown(false);
        refocus();
      } else if (isCounterSaleIncomplete(err)) {
        return true; // finish the half-written sale: the SAME key, the SAME body
      } else {
        // Not an answer: the lock and banner stay, and the clerk is told the CHECK failed (fixed copy).
        setLookupFailed(true);
      }
      return false;
    }
    // The SERVER's answer is the verdict (it applied POST's own rule for the method this attempt rang): never re-derived here.
    // A partly stored tender (not recorded, balance owing) is finished by re-POSTing the SAME key and body; the attempt stays held.
    if (res.paymentRecorded === false && res.balanceDue > 0) return true;
    attemptRef.current = null;
    clearHeldAttempt(heldKey);
    setOutcomeUnknown(false);
    const { method: sentMethod, amount } = attempt.dto.payment;
    setEnteredTender(
      sentMethod === "CASH" && amount != null && res.paymentRecorded !== false ? amount : null,
    );
    finishSale({ ...res, method: res.method ?? sentMethod }, attempt.next);
    return false;
  };

  // Auto-print: runs after the receipt has committed to the DOM, so the page printed IS the receipt.
  const printAfterRenderRef = React.useRef<{ reset: boolean; note?: LastSaleNote } | null>(null);
  React.useEffect(() => {
    if (!receipt || !printAfterRenderRef.current) return;
    const { reset, note } = printAfterRenderRef.current;
    printAfterRenderRef.current = null;
    window.print(); // once per completed sale
    if (reset) {
      resetSale();
      if (note) setLastSale(note);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receipt]);

  const toggleAutoPrint = (on: boolean) => {
    setAutoPrint(on);
    writeAutoPrint(on);
  };

  // A failed check keeps its retry panel up through a retry (CQ-30, see `keepRetryPanel`).
  if (keepRetryPanel) {
    return <CounterGateOffline onRetry={gate.retry} retrying={gate.retrying || gate.loading} />;
  }

  // The features answer is not in yet: an empty, non-interactive placeholder, with no copy (neither the sale UI nor a false
  // "not turned on").
  if (gate.loading) return <div data-testid="counter-sale-loading" aria-busy="true" />;

  // BO-07: the counter is on for the business but this operator's admin has not turned selling on for their account (read
  // live; a PERMISSION_DENIED from any till call lands here too). A plain panel, checked before the "off" copy, never a toast.
  if (gate.mayUseTill === false && counterSaleGate(gate.capability).showButton) {
    return (
      <div className="mx-auto max-w-md p-4 text-sm" data-testid="counter-sale-no-access">
        {COUNTER_NO_ACCESS_COPY}
      </div>
    );
  }

  // Missing means dark: loading, error, unknown, a response without the capability, or counter "off" all render NO sale UI
  // (a deep link or a stale tab). Only "optional" / "always" open the screen.
  if (!gate.showButton) {
    return (
      <div className="mx-auto max-w-md p-4 text-sm" data-testid="counter-sale-off">
        {COUNTER_SALES_DISABLED_COPY}
      </div>
    );
  }

  if (receipt) {
    return (
      <div
        className="mx-auto max-w-md space-y-4 p-4 print:max-w-none print:p-0"
        data-testid="counter-sale-receipt"
      >
        <CounterReceiptBody
          receipt={receipt}
          lines={lines}
          enteredTender={enteredTender}
          profile={settings}
          fallbackMethod={method}
          customerName={receiptCustomerName(customer)}
          orderDate={orderDate || undefined}
          headingRef={receiptHeadingRef}
        />
        <CounterPaymentNotRecorded receipt={receipt} onReceipt={setReceipt} />
        <CounterCreditOverLimit receipt={receipt} customerName={customer?.businessName} />
        <CounterReceiptActions
          orderId={receipt.orderId}
          invoiceIds={receipt.invoiceIds?.length ? receipt.invoiceIds : [receipt.invoiceId]}
          customer={customer}
          onNewSale={resetSale}
        />
      </div>
    );
  }

  return (
    <div
      className="mx-auto w-full max-w-5xl space-y-4 p-4 max-md:mb-[calc(-1*var(--counter-main-pb,0px))] max-md:pb-0"
      style={
        {
          "--counter-bar-h": `${barHeight}px`,
          "--counter-main-pb": `${mainPad}px`,
        } as React.CSSProperties
      }
      data-testid="counter-sale-screen"
      data-counter-screen
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Counter sale</h1>
        <CounterTodaysSales />
        <ParkedSales
          cart={{
            lines,
            customer,
            method,
            tendered,
            reference,
            checkDate,
            orderDate,
            walkIn: buyerChoice.kind === "walk-in",
          }}
          blocked={
            locked ||
            salePosting ||
            createDraft.isPending ||
            scanBusy ||
            reprice.blocked ||
            shipIntent ||
            (orderDateSet !== "" && zoneStatus !== "ready")
          }
          summary={{ items: lines.length, total: totals.total }}
          inFlight={() => saleInFlight() || shipRunningRef.current || scanBusyRef.current}
          canEditPrices={mayEditPrices}
          onBusyChange={onParkBusy}
          onParked={() => {
            liveCart.dropStored(); // one copy only: the server has it now, so a sign-out cannot park it twice
            resetSale();
          }}
          onRestore={restoreParked}
        />
        <CounterDateChip
          value={orderDate}
          today={today || undefined}
          onChange={(d) => {
            setOrderDate(d);
            // fixing the date answers a date refusal: its message and the red ring go (any other message stays)
            setError((e) => (isOrderDateRefusalCopy(e) ? "" : e));
          }}
          disabled={locked || salePosting || parkBusy}
          refused={isOrderDateRefusalCopy(error)}
          onDone={refocusAfterDialog}
          onScan={submitScanText}
          onScanKey={startScanHandover}
          todayFailed={zoneStatus === "failed"}
        />
        {gate.offerShipInstead ? (
          <WriteButton
            className="min-h-[44px]"
            variant="secondary"
            disabled={locked || salePosting || createDraft.isPending}
            onClick={onShipClick}
          >
            Ship this order instead
          </WriteButton>
        ) : null}
      </div>

      {lastSale ? <CounterLastSale note={lastSale} /> : null}

      <div
        className="flex flex-col gap-4 [&>*]:min-w-0 md:grid md:grid-cols-[minmax(0,1fr)_320px] md:items-start xl:grid-cols-[minmax(0,1fr)_380px]"
        data-testid="counter-sale-columns"
      >
        <div className="min-w-0 space-y-4" data-testid="counter-cart-column">
          {/* S5: who's buying? Walk-in is one explicit tap, never the default */}
          <section aria-label="Customer" className="space-y-2">
            <CounterBuyerChoice
              kind={buyerChoice.kind}
              customerName={customer?.businessName}
              disabled={lineLocked}
              onWalkIn={() => {
                if (lineLocked || saleInFlight()) return;
                setWalkInUndo(customer && !customer.isWalkIn ? customer : null);
                setCustomer(null);
                buyerChoice.chooseWalkIn();
              }}
              onNewCustomer={
                (noMatchAddShows(matches.length, customerSearch, customersAnswered) &&
                  !heldMatches) ||
                heldMatches?.exactName
                  ? undefined
                  : (opener) => door.open("", opener)
              }
            />
            <input
              {...customerListbox.inputProps}
              onKeyDown={(e) => {
                if (e.key === "Enter" && customerSearch.trim() !== "" && !customersAnswered) {
                  e.preventDefault();
                  setStillSearching(true);
                  return;
                }
                customerListbox.inputProps.onKeyDown(e);
              }}
              ref={customerFindRef}
              aria-label="Find a customer"
              className="min-h-[44px] w-full rounded border px-3 py-2 text-base"
              placeholder="Find a customer"
              disabled={lineLocked}
              value={customerSearch}
              onChange={(e) => {
                if (lineLocked || saleInFlight()) return;
                setCustomerSearch(e.target.value);
                setStillSearching(false);
              }}
            />
            {customer && !customer.isWalkIn ? (
              <CounterCustomerCredit customerId={customer.id} />
            ) : null}
            {walkInUndo && customer === null ? (
              <p
                role="status"
                className="flex flex-wrap items-center gap-x-3 text-sm text-brand-700"
                data-testid="counter-walkin-undo"
              >
                <span>Now a walk-in sale.</span>
                <button
                  type="button"
                  className={cn(TAP_TARGET, "underline disabled:opacity-40")}
                  disabled={lineLocked}
                  onClick={() => {
                    if (lineLocked || saleInFlight()) return;
                    pickCustomer(walkInUndo);
                  }}
                >
                  Undo
                </button>
              </p>
            ) : null}
            {reprice.noteText ? (
              <p
                role="status"
                className="flex flex-wrap items-center gap-x-3 text-sm text-brand-700"
                data-testid="counter-reprice-note"
              >
                <span>{reprice.noteText}</span>
                <button
                  type="button"
                  className={cn(TAP_TARGET, "underline disabled:opacity-40")}
                  disabled={lineLocked}
                  onClick={reprice.undo}
                >
                  Undo
                </button>
                <button
                  type="button"
                  className={cn(TAP_TARGET, "underline")}
                  onClick={reprice.dismiss}
                >
                  Dismiss
                </button>
              </p>
            ) : null}
            {shipIntent && isWalkIn && lines.length > 0 ? (
              <p
                role="status"
                className="text-sm font-medium text-brand-700"
                data-testid="ship-who"
              >
                {COUNTER_SHIP_WALK_IN_CAPTION}
              </p>
            ) : null}
            {stillSearching && !customersAnswered ? (
              <p role="status" className="text-sm text-navy/70">
                Still searching
              </p>
            ) : null}
            <CounterCustomerMatches
              listbox={customerListbox.listbox}
              search={customerSearch}
              matches={matches as PickedCustomer[]}
              answered={customersAnswered}
              held={heldMatches}
              disabled={lineLocked}
              onPick={pickCustomer}
              onCreateNew={door.open}
            />
            {door.modal}
          </section>

          {/* SA-747: quick keys; a tap is the scan add path, and a frozen cart ignores it */}
          <QuickKeysGrid
            locked={lineLocked}
            onAdd={(key, e) => {
              if (lineLocked || saleInFlight() || receipt) return;
              addProduct(key.product, key.sellLevel, 1);
              refocusAfterPointer(e); // a keyboard activation keeps focus on the key, like the tender buttons
            }}
          />

          {/* scan / search: always focused; a typed quantity multiplies the next scan */}
          <div
            ref={scanBarRef}
            className="sticky top-0 z-20 bg-white"
            data-testid="counter-scan-bar"
          >
            {/* SA-1059: inline above the field, inside the sticky bar, so the strip never covers the cart */}
            {touchFirst && cameraOpen ? (
              <CounterCameraStrip
                engine={cameraEngine}
                enabled={cameraEnabled}
                frameBlocked={() => cameraFrameBlocked(scanRef.current)}
                onCode={onCameraCode}
                added={lastRead && !scan.message ? scanCue || scan.added : ""}
                onUndo={undoRead}
                onClose={toggleCamera}
                buyer={{ kind: buyerChoice.kind, name: customer?.businessName }}
              />
            ) : null}
            <form onSubmit={onScanSubmit} className="flex items-center gap-2 py-2">
              <input
                ref={scanRef}
                aria-label="Scan or search items"
                className="min-h-[44px] w-full text-ellipsis rounded border px-3 py-2 text-base"
                placeholder="Scan or type an item"
                aria-describedby="counter-scan-hint"
                {...live.nav.inputProps}
                value={scanText}
                disabled={lineLocked}
                onChange={(e) => {
                  if (lineLocked || saleInFlight()) return;
                  lastScanActivityRef.current = performance.now();
                  scan.dismissMessage(); // F05: a miss message goes at the next keystroke
                  setScanText(e.target.value);
                }}
                onKeyDown={(e) => {
                  // POS-3: Ctrl/Cmd+Z with an empty scan field takes the last removal back (the same as the Undo button).
                  if (
                    (e.ctrlKey || e.metaKey) &&
                    e.key.toLowerCase() === "z" &&
                    !scanText &&
                    undo
                  ) {
                    e.preventDefault();
                    undoRemove();
                  }
                  if (live.nav.onKeyDown(e)) return; // W-852: Arrow keys move the highlight; Enter adds the highlighted row
                  if (e.key === "Enter" && !scanText.trim()) {
                    e.preventDefault(); // an empty Enter is never a scan
                    if (
                      lines.length > 0 &&
                      !lineLocked &&
                      !scanBusyRef.current &&
                      performance.now() - lastScanActivityRef.current >= EMPTY_ENTER_QUIET_MS
                    )
                      focusPayment(); // the next keys are the payment
                  }
                  // W-1184: Esc on an empty scan field moves the cursor to the way out, in one key: "Resume sale" when a
                  // sale is waiting, else "Exit counter". It only MOVES focus (the next Enter decides), so a stray Esc loses nothing.
                  if (e.key === "Escape" && !scanText && !e.defaultPrevented) {
                    const out =
                      document.querySelector<HTMLElement>(
                        '[data-testid="counter-resume-bar"] button',
                      ) ?? document.querySelector<HTMLElement>('button[aria-label="Exit counter"]');
                    if (out) {
                      e.preventDefault();
                      out.focus();
                    }
                  }
                }}
                onBlur={(e) => {
                  // only when focus is LOST (a click on blank space); Tab/click to another control keeps it there
                  if (!receipt && !locked && !e.relatedTarget) refocus();
                }}
                autoFocus={!touchFirst}
              />
              {touchFirst ? (
                <button
                  type="button"
                  aria-label="Scan with camera"
                  aria-pressed={cameraOpen}
                  onClick={toggleCamera}
                  className={cn(
                    "flex h-11 w-11 shrink-0 items-center justify-center rounded border",
                    cameraOpen ? "border-brand-500 bg-brand-500 text-white" : "bg-white text-navy",
                  )}
                >
                  <Camera className="h-5 w-5" aria-hidden />
                </button>
              ) : null}
              {scan.pendingQty > 1 ? (
                <span
                  className="rounded bg-amber-100 px-2 py-1 text-sm font-semibold"
                  data-testid="pending-qty"
                >
                  ×{scan.pendingQty}
                </span>
              ) : null}
            </form>
            {cameraOffNote && !cameraOpen ? (
              <p
                role="status"
                className="pb-1 text-xs text-navy/70"
                data-testid="counter-camera-off"
              >
                Camera off. Tap Scan with camera to turn it back on.
              </p>
            ) : null}
          </div>
          {/* W-852: in the page flow (not a floating panel) so the fixed payment bar at 390 never covers a row. */}
          <CounterLiveMatches live={live} onPick={pickLive} />
          {/* The multiply tip lives under the field: in the placeholder it was cut off at 390px. */}
          <p id="counter-scan-hint" className="-mt-1 text-xs text-navy/70" data-testid="scan-hint">
            Type a quantity first to multiply.
          </p>
          <CounterScanFeedback
            miss={scan.message}
            cue={scanCue}
            added={scan.added}
            onCreate={
              newItem.open && scan.missCode
                ? () => newItem.open?.(scan.missCode, scan.missCamera ? "camera" : "scanBox")
                : undefined
            }
          />
          {newItem.modal}
          {scan.failed ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm"
              data-testid="counter-scan-error"
            >
              <span>{COUNTER_SCAN_FAILED_COPY}</span>
              <Button className="min-h-[44px]" onClick={scan.retry}>
                Retry
              </Button>
              <Button className="min-h-[44px]" variant="secondary" onClick={scan.dismissFailure}>
                Skip this scan
              </Button>
              {scan.waiting > 1 ? <span>{scan.waiting - 1} more waiting</span> : null}
            </div>
          ) : null}
          {scan.picker ? (
            <div className="space-y-1" data-testid="counter-scan-picker">
              {scan.picker.category ? (
                <p className="text-sm font-medium" data-testid="counter-category-heading">
                  {scan.picker.category.name}: {scan.picker.matches.length} items
                </p>
              ) : null}
              <DidYouMeanPicker
                matches={scan.picker.matches.map((p: any) => ({
                  id: p.id,
                  name: displayProductName(p),
                }))}
                onConfirm={(m) =>
                  scan.choose(scan.picker?.matches.find((p: any) => p.id === m.id) ?? m)
                }
                onCancel={scan.cancelPicker}
              />
              {scan.picker.category?.hasMore ? (
                <Button
                  type="button"
                  variant="secondary"
                  className="min-h-[44px]"
                  disabled={scan.moreBusy}
                  onClick={() => void scan.loadMore()}
                >
                  Show more
                </Button>
              ) : null}
              {scan.waiting > 1 ? (
                <p className="text-sm">{scan.waiting - 1} more scans waiting</p>
              ) : null}
            </div>
          ) : null}

          {liveCart.notice ? (
            <div
              role="status"
              className="flex items-center justify-between gap-2 rounded border border-navy/20 bg-navy/5 p-2 text-sm"
              data-testid={
                liveCart.notice === "restored"
                  ? "counter-cart-restored"
                  : liveCart.notice === "other-tab"
                    ? "counter-cart-other-tab"
                    : "counter-cart-cleared-elsewhere"
              }
            >
              <span>
                {liveCart.notice === "restored"
                  ? "We put back your unfinished sale."
                  : liveCart.notice === "other-tab"
                    ? "Another tab has an unfinished sale. This tab's cart won't survive a refresh."
                    : "That sale was finished in another tab."}
              </span>
              <Button className="min-h-[44px]" variant="secondary" onClick={liveCart.dismissNotice}>
                OK
              </Button>
            </div>
          ) : null}
          <CartMovableList
            className="divide-y rounded border"
            aria-label="Items"
            sortable={lineMove.sortable}
            onMove={lineMove.onMove}
            enabled={lineMove.enabled}
            // B1373: a line's quantity fields are the order row's (typed live). Enter hands the cursor back to the scan box;
            // so does Tab out of a line's LAST quantity field after the clerk typed in it (a plain Tab moves on normally).
            onFocus={(e) => {
              if ((e.target as HTMLElement) !== typedQtyRef.current) typedQtyRef.current = null;
            }}
            onChange={(e) => {
              const t = e.target as HTMLElement;
              if (isQtyBox(t)) typedQtyRef.current = t;
            }}
            onKeyDown={(e) => {
              if (!handsBackToScan(e, typedQtyRef.current)) return;
              e.preventDefault();
              typedQtyRef.current = null;
              refocusFromActive();
            }}
          >
            {lines.length === 0 ? (
              <li className="p-3 text-sm text-navy/60">No items yet.</li>
            ) : null}
            {lines.map((l) => (
              <CounterLineRow
                key={l.tempId}
                line={l}
                stock={lineStock.get(l.tempId)}
                needsLicense={needsLicense(l)}
                locked={lineLocked}
                onStep={stepItem}
                onRemove={removeLine}
                onNote={noteLine}
                onQty={typeQty}
                canEditPrices={mayEditPrices}
                priceTier={reprice.tierFor(l.productId)}
                customerName={customer?.businessName}
                historyCustomerId={customer && !customer.isWalkIn ? customer.id : null}
                onPriceEdit={editPrice}
                onPriceReset={resetPrice}
                onPriceClosed={refocus}
                onNoteClosed={refocus}
                hideOriginalPrice={settings?.hideOriginalPrice === true}
                moveId={l.tempId}
                active={l.tempId === lines[lines.length - 1]?.tempId}
              />
            ))}
          </CartMovableList>

          <PlaceTotals place="counter" lines={lines} />

          <div
            role="status"
            aria-live="polite"
            aria-label="Removed item"
            data-testid="line-undo-bar"
            className={cn(
              undo &&
                "flex items-center justify-between gap-2 rounded border border-navy/20 bg-navy/5 p-2 text-sm",
            )}
            {...undoBar}
          >
            {undo ? (
              <>
                <span>Line removed.</span>
                <button
                  type="button"
                  className={cn(
                    TAP_TARGET,
                    "rounded border px-3 font-semibold disabled:opacity-40",
                  )}
                  aria-label={`Undo: put back ${undo.line.name}`}
                  disabled={lineLocked}
                  onClick={undoRemove}
                >
                  Undo
                </button>
              </>
            ) : null}
          </div>

          <CounterReturnsMount
            customerId={namedCustomer ? customer.id : null}
            walkIn={buyerChoice.kind === "walk-in"}
            ret={ret}
          />
        </div>

        <div
          className="contents [&>*]:min-w-0 md:sticky md:top-4 md:block md:max-h-[calc(100vh-5rem)] md:min-w-0 md:space-y-4 md:overflow-y-auto"
          data-testid="counter-payment-column"
        >
          {/* payment on the same screen */}
          <section
            ref={(el) => {
              paymentRef.current = el;
              setPaymentEl(el);
            }}
            aria-label="Payment"
            className="space-y-3"
          >
            {licenseNeeded ? (
              <p className="text-sm text-amber-800" data-testid="counter-license-note">
                {COUNTER_LICENSE_NOTE}
              </p>
            ) : null}
            <div
              className="flex flex-wrap gap-2"
              role="radiogroup"
              aria-label="Payment method"
              data-testid="counter-tender-methods"
              onKeyDown={onTenderKeyDown}
            >
              {tenderOptions.map((m) => (
                <button
                  key={m.method}
                  type="button"
                  role="radio"
                  disabled={m.disabled || locked}
                  aria-checked={method === m.method}
                  tabIndex={m.method === tabStopMethod ? 0 : -1}
                  data-method={m.method}
                  className={cn(
                    TAP_TARGET,
                    "rounded border px-3 text-sm disabled:opacity-40",
                    method === m.method && "border-brand-600 bg-brand-50 font-semibold",
                  )}
                  onClick={(e) => {
                    chooseMethod(m.method);
                    refocusAfterPointer(e);
                  }}
                >
                  {m.label}
                </button>
              ))}
            </div>

            {method === "CASH" ? (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-2">
                  {quickTenderOptions(payTotal).map((q) => (
                    <button
                      key={q.label}
                      type="button"
                      disabled={q.disabled || locked}
                      className={cn(TAP_TARGET, "rounded border px-3 text-sm disabled:opacity-40")}
                      onClick={(e) => {
                        decideTender(); // cash is in the drawer: a late terms read must not flip the sale
                        setTendered(String(q.amount));
                        clearUnderpaidError();
                        refocusAfterPointer(e);
                      }}
                    >
                      {q.label}
                    </button>
                  ))}
                </div>
                <label className="block text-sm">
                  Amount tendered
                  <input
                    ref={tenderRef}
                    aria-label="Amount tendered"
                    inputMode="decimal"
                    className="mt-1 min-h-[44px] w-full rounded border px-3 py-2"
                    value={tendered}
                    disabled={locked}
                    onChange={(e) => {
                      decideTender(); // cash is in the drawer: a late terms read must not flip the sale
                      setTendered(e.target.value);
                      clearUnderpaidError();
                    }}
                    onBlur={tenderEnter.disarm}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        if (e.repeat) return; // a held Enter is not a second press
                        onTenderEnter();
                      }
                    }}
                  />
                </label>
              </div>
            ) : null}

            {method === "CHECK" ? (
              <CounterCheckDetails
                reference={reference}
                onReferenceChange={setReference}
                checkDate={shownCheckDate}
                onCheckDateChange={setCheckDate}
                today={today}
                zoneStatus={zoneStatus}
                onRetryZone={zoneRead.retry}
                walkIn={noAccount}
                disabled={locked}
                notReceived={checkNotReceived}
                onNotReceivedChange={onNotReceivedChange}
                onPutOnAccount={() => {
                  chooseMethod("ON_ACCOUNT");
                  setError("");
                  focusPaymentControl(
                    document.querySelector<HTMLElement>('[data-method="ON_ACCOUNT"]'),
                  );
                }}
              />
            ) : null}

            {(method === "CHECK" || method === "CARD") && !walkInBuyer ? (
              <>
                <CounterPartPayField
                  value={tendered}
                  onChange={(v) => {
                    setTendered(v);
                    clearUnderpaidError();
                    setError((e) => (isPartPayProblemCopy(e) ? "" : e));
                  }}
                  disabled={locked}
                  inputRef={tenderRef}
                  onEnter={() => void completeSale(false)}
                />
                {creditView.autoApplyCredit.state === "failed" ? (
                  <CounterPartPayCreditError onRetry={retryCredit} />
                ) : null}
              </>
            ) : null}

            {tenderEnter.armed ? (
              <p role="status" className="text-sm font-medium text-navy">
                {putOnAccount ? ON_ACCOUNT_ARM_COPY : "Press Enter again to complete the sale."}
              </p>
            ) : null}
          </section>

          <label className="flex min-h-[44px] items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-5 w-5 max-lg:h-11 max-lg:w-11"
              checked={autoPrint}
              onChange={(e) => toggleAutoPrint(e.target.checked)}
            />
            Print receipt automatically
          </label>

          {outcomeUnknown ? (
            <div
              role="alert"
              className="space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm"
              data-testid="counter-outcome-unknown"
            >
              <p className="font-semibold">{COUNTER_OUTCOME_UNKNOWN_COPY}</p>
              {lookupFailed ? <p>{COUNTER_LOOKUP_FAILED_COPY}</p> : null}
              {recordedHref ? (
                <p>
                  The sale was recorded.{" "}
                  <Link href={recordedHref} className="text-brand-700 underline">
                    Open it
                  </Link>{" "}
                  to check it. Try again finishes it once, without ringing it twice.
                </p>
              ) : null}
              {heldCorrupt ? <p>{COUNTER_DISCARD_COPY}</p> : null}
              <div className="flex flex-wrap items-center gap-3">
                {heldCorrupt ? (
                  <Button className="min-h-[44px]" variant="secondary" onClick={resetSale}>
                    Discard and start a new sale
                  </Button>
                ) : (
                  <>
                    <Button
                      className="min-h-[44px]"
                      onClick={() => void completeSale(false, true)}
                      disabled={createSale.isPending || lookupSale.isPending}
                    >
                      Try again
                    </Button>
                    <Button
                      className="min-h-[44px]"
                      variant="secondary"
                      onClick={() => void checkSaleStatus()}
                      disabled={createSale.isPending || lookupSale.isPending}
                    >
                      Check sale status
                    </Button>
                  </>
                )}
                <Link
                  href="/orders"
                  className="inline-flex min-h-[44px] items-center text-brand-700 underline"
                >
                  Check recent sales
                </Link>
              </div>
            </div>
          ) : null}

          {shipFailed ? (
            <p role="alert" className="text-sm text-red-700" data-testid="counter-ship-failed">
              {COUNTER_SHIP_FAILED_COPY}
            </p>
          ) : null}

          {reprice.unconfirmed === "failed" ? (
            <p
              role="alert"
              className="text-sm text-red-700"
              data-testid="counter-price-layer-failed"
            >
              Couldn&apos;t load this customer&apos;s prices.{" "}
              <button type="button" className={cn(TAP_TARGET, "underline")} onClick={reprice.retry}>
                Retry
              </button>
            </p>
          ) : reprice.unconfirmed === "incomplete" ? (
            <p
              role="status"
              className="text-sm text-navy/70"
              data-testid="counter-price-layer-incomplete"
            >
              {PRICE_LAYER_TOO_MANY_COPY}
            </p>
          ) : reprice.unconfirmed === "pending" ? (
            <p
              role="status"
              className="text-sm text-navy/70"
              data-testid="counter-price-layer-pending"
            >
              Checking this customer&apos;s prices…
            </p>
          ) : reprice.failed ? (
            <p role="alert" className="text-sm text-red-700" data-testid="counter-reprice-failed">
              Couldn&apos;t update prices for this customer. The old prices are still showing.{" "}
              <button type="button" className={cn(TAP_TARGET, "underline")} onClick={reprice.retry}>
                Retry price update
              </button>
            </p>
          ) : reprice.blocked ? (
            <p role="status" className="text-sm text-navy/70" data-testid="counter-reprice-busy">
              Updating prices…
            </p>
          ) : null}

          {scanBusy ? (
            <p role="status" className="text-sm text-navy/70" data-testid="counter-scan-busy">
              Adding scanned items…
            </p>
          ) : null}

          {/* SA-733r6: read-only keeps the cart; Charge is disabled and says why - above the bar, so the bar's box never moves. */}
          <ReadOnlyHint className="text-sm text-slate-700" />
          {/* SA-1059: room to scroll the scan bar to the top while the camera strip is open (set by the layout effect above) */}
          {touchFirst && cameraOpen ? (
            <div
              ref={cameraRoomRef}
              aria-hidden
              data-testid="counter-camera-room"
              className="md:hidden"
            />
          ) : null}
          <div
            ref={barRef}
            className="sticky bottom-0 z-20 space-y-2 border-t bg-white pb-[calc(0.5rem+env(safe-area-inset-bottom,0px))] pt-2 max-md:bottom-[calc(-1*var(--counter-main-pb,0px))] md:static md:border-t-0 md:py-0"
            data-testid="counter-checkout-bar"
          >
            {/* R7b 1.3: below md the Payment section sits above the bar, out of sight: the bar names the chosen tender, from a
                LIST of tenders (one today; the split-tender seam), and "Change payment" brings the section back. */}
            {paymentOffScreen ? (
              <button
                type="button"
                className={cn(
                  TAP_TARGET,
                  "flex w-full items-center justify-between gap-2 rounded border px-3 text-left text-sm md:hidden",
                )}
                data-testid="counter-bar-tender"
                disabled={locked}
                onClick={bringPaymentIntoView}
              >
                <span className="min-w-0 truncate font-medium">
                  {barTenders.map((t) => t.text).join(" + ")}
                </span>
                <span className="shrink-0 text-brand-700 underline">Change payment</span>
              </button>
            ) : null}
            {/* CQ-08: the number explains itself, in the receipt's order: Subtotal at the system prices, Discounts, Tax,
                each named regulated charge, then the total. Every figure is the one the receipt prints. */}
            <div className="flex justify-between text-sm" data-testid="running-subtotal">
              <span>Subtotal</span>
              <span>{money(roundMoney(totals.subtotal + discounts))}</span>
            </div>
            {discounts > 0 ? (
              <div className="flex justify-between text-sm" data-testid="running-discounts">
                <span>Discount</span>
                <span>−{money(discounts)}</span>
              </div>
            ) : null}
            {totals.tax > 0 ? (
              <div className="flex justify-between text-sm" data-testid="running-tax">
                <span>Tax</span>
                <span>{money(totals.tax)}</span>
              </div>
            ) : null}
            {totals.chargeLines.map((c) => (
              <div
                key={c.key}
                className="flex justify-between text-sm"
                data-testid={`running-charge-${c.key}`}
              >
                <span>{c.label}</span>
                <span>{money(c.amount)}</span>
              </div>
            ))}
            {/* W-1185: the item count to check against the goods; in the sticky bar it stays on screen while scanning. */}
            <LineCountChip lines={lines} />
            <CounterRunningTotal
              total={totals.total}
              cash={method === "CASH"}
              due={amountDue(payTotal, tenderedNum)}
              returned={ret.returned}
              payTotal={payTotal}
            />

            {method === "CASH" ? (
              <p className="text-3xl font-bold" data-testid="change-due" role="status">
                {changeDue(payTotal, tenderedNum) > 0
                  ? `Change ${money(changeDue(payTotal, tenderedNum))}`
                  : `Amount due ${money(amountDue(payTotal, tenderedNum))}`}
              </p>
            ) : null}
            {ret.storeCredit > 0 ? (
              <p className="text-sm font-semibold text-navy" data-testid="return-store-credit">
                {CREDIT_WORDS.noun} {money(ret.storeCredit)}
              </p>
            ) : null}

            {putOnAccount ? (
              <p className="text-sm font-medium text-navy" data-testid="counter-on-account">
                {onAccountCopy(payTotal, creditMayApply(creditView.autoApplyCredit))}
              </p>
            ) : null}
            {partSplit ? (
              <CounterPartPaySplit
                split={partSplit}
                creditMayApply={creditMayApply(creditView.autoApplyCredit)}
              />
            ) : null}
            {partPayEqualsTotal({
              method: resolveTender(method, checkNotReceived).method,
              isWalkIn: walkInBuyer,
              total: payTotal,
              tendered: tenderedNum,
            }) ? (
              <p className="text-sm text-muted-foreground" data-testid="counter-part-pay-full">
                {PART_PAY_FULL_COPY}
              </p>
            ) : null}

            {overTotalProblem ? (
              <p role="alert" className="text-sm text-red-700" data-testid="counter-part-pay-over">
                {overTotalProblem}
              </p>
            ) : null}

            {/* The payment / sale error lives in the bar: below the fold it was out of sight at 390px (row 238). */}
            {error ? (
              <p role="alert" className="text-sm text-red-700">
                {error}
              </p>
            ) : null}

            {!buyerChoice.chosen ? (
              <p
                id="counter-buyer-reason"
                className="text-sm font-medium text-brand-700"
                data-testid="counter-buyer-reason"
              >
                {BUYER_REASON_COPY}
              </p>
            ) : null}

            <CounterDateReminder
              value={orderDate}
              today={today || undefined}
              todayFailed={zoneStatus === "failed"}
              onRetry={zoneRead.retry}
              retrying={zoneRead.isFetching}
            />
            <div className="flex flex-wrap gap-2" data-testid="counter-checkout-actions">
              <Button
                className="min-h-[44px]"
                onClick={() => void completeSale(false)}
                aria-describedby={completeDescribedBy}
                disabled={
                  readOnlyGate.readOnly ||
                  !buyerChoice.chosen ||
                  salePosting ||
                  createDraft.isPending ||
                  locked ||
                  scanBusy ||
                  reprice.blocked ||
                  parkBusy ||
                  overTotalProblem !== null
                }
              >
                {putOnAccount ? onAccountLabel("show receipt") : "Complete & show receipt"}
              </Button>
              <Button
                className="min-h-[44px]"
                variant="secondary"
                onClick={() => void completeSale(true)}
                aria-describedby={completeDescribedBy}
                disabled={
                  readOnlyGate.readOnly ||
                  !buyerChoice.chosen ||
                  salePosting ||
                  createDraft.isPending ||
                  locked ||
                  scanBusy ||
                  reprice.blocked ||
                  parkBusy ||
                  overTotalProblem !== null
                }
              >
                {putOnAccount ? onAccountLabel("next sale") : "Complete & next sale"}
              </Button>
            </div>
          </div>
        </div>
      </div>
      {rw.dialog}
    </div>
  );
}
