import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { ios } from "@routeflow/ui/tokens";
import {
  FilterChipRow,
  NavBackButton,
  NavBar,
  SearchBar,
  SegmentedControl,
} from "@routeflow/ui/mobile/ios";
import {
  useAdminCustomer,
  useAdminCustomers,
  useBusinessSettings,
  useInvoiceSettings,
} from "../../../../lib/api/admin";
import { useProductCategories } from "../../../../lib/api/products";
import { useProductSearch } from "../../../../lib/use-product-search";
import { mergeProductIndex } from "../../../../lib/paged-rows";
import { useCreateInvoice, type CreateInvoiceItem } from "../../../../lib/api/invoices";
import { depositErrors, depositPayload } from "../../../../lib/invoice-deposit";
import {
  useCreateSale,
  type CreateSaleDto,
  type CreateSaleItemInput,
} from "../../../../lib/api/orders";
import { useRestrictionWarningRetry } from "../../../../lib/use-restriction-warning-retry";
import { decideTrayPrice, reasonRequiredMessage } from "../../../../lib/staff-price-override";
import { useTrackedCategories } from "../../../../lib/api/tracked-categories";
import { saleModeGate } from "../../../../lib/sale-mode";
import { showToast } from "../../../../lib/toast";
import { PriceLayerGateNotice } from "../../../../components/PriceLayerGateNotice";
import { useCustomerPickGate } from "../../../../components/new-order/use-customer-pick-gate";
import {
  setLineBoxes,
  setLinePieces,
  setLineQty,
  setLineUnits,
  stepLineQty,
} from "../../../../lib/sale-line";
import { useQueryClient } from "@tanstack/react-query";
import { UnitPickerRow } from "../../../../components/UnitPickerRow";
import { useDefaultUnitResolver } from "../../../../hooks/useDefaultUnitResolver";
import {
  anyLineLoading,
  applyAddToItems,
  editItemLine,
  refusedScanOutcome,
  reserveAdd,
  settleBeforeConfirm,
  UNITS_BLOCKED_MESSAGE,
} from "../../../../lib/pending-unit-adapter";
import {
  isStaffRole,
  mergeResolvedDefaults,
  refusesLineEdit,
} from "../../../../lib/default-unit-line";
import { fetchProductUnits, productUnitsKey } from "../../../../lib/api/product-units";
import { buildUnitOptions, unitPriceBase, type UnitOption } from "../../../../lib/unit-options";
import type { ProductUnitLevel } from "@routeflow/types";
import { needsUnitLabelConfirm } from "../../../../lib/scan-unit-confirm";
import {
  UNIT_NOT_OFFERED_MESSAGE,
  chooseInvoiceUnit,
  dropStaleUnitLines,
  offeredByLadder,
  invoiceItemDto,
  invoiceItemOverride,
  invoiceTotalsLine,
  normalizeInvoiceUnitLines,
  withUnitListPrices,
  pickerLineOf,
  saleItemDto,
  unitNotOfferedCode,
  type InvoiceLineState,
} from "../../../../lib/invoice-unit-pick";
import { resolveProductByCode } from "../../../../lib/barcode-resolve";
import { canRemoveLooseUnits, looseUnitsVisible } from "../../../../lib/loose-units";
import {
  makeScanHandler,
  runWedgeSubmit,
  scanAcceptOpts,
  type ScanLadderDeps,
} from "../../../../lib/scan-ladder";
import { createScanAttempt, createWedgeSubmitHandler } from "../../../../lib/wedge-submit";
import { createScanAcceptGuard } from "../../../../lib/scan-accept-guard";
import { resolveScanSellLevel } from "@routeflow/scanning";
import type { SellLevel } from "@routeflow/pricing";
import { findExactScanMatch, levelsForScan, looksLikeScanCode } from "../../../../lib/wedge-scan";
import { useAuthStore } from "../../../../lib/auth-store";
import { hasUnsavedInvoiceDraft, shouldConfirmDiscard } from "../../../../lib/discard-guard";
// Compose "<Parent> - <Variant>" so variants don't show as "Strawberry" alone.
import { displayProductName as displayName } from "../../../../lib/product-display";
import {
  computeLineSubtotal,
  customerTierFor,
  effectiveQty,
  type CustomerLayerUnit,
} from "@routeflow/pricing";
import { useCustomerPriceLayer } from "../../../../lib/api/price-layer";
import { lineIsSpecial, packLinePrice, withLayerBase } from "../../../../lib/cart-order-total";
import { guardLayerSave, priceLayerGate } from "../../../../lib/price-layer-gate";
import { useCustomerPrices } from "../../../../lib/api/customers";
import {
  computeInvoiceTotals,
  invoiceLineDto,
  type InvoiceTotals,
  type InvoiceTotalsLine,
} from "../../../../lib/invoice-totals";
import { newDocumentDiscountBase } from "../../../../lib/discount-tax-base";
import { invoiceLineCount, lineCountLabel } from "../../../../lib/invoice-line-count";
import {
  heldNotesText,
  invoiceNotesField,
  runInvoiceNotesSeed,
} from "../../../../lib/invoice-notes";
import {
  DEFAULT_TERMS,
  ISO_DATE,
  TERM_CHIPS,
  afterDueDateTyped,
  defaultTermsFor,
  dueDateAfterIssueChange,
  dueDateFor,
  plainInvoiceTermsFields,
  todayPlusDays,
} from "../../../../lib/invoice-terms";
import { MoneyTextInput } from "../../../../components/MoneyTextInput";
import { alertInfo, chooseAction, confirm } from "../../../../lib/confirm";
import { createSaleAttemptKey } from "../../../../lib/sale-attempt-key";
import {
  INVOICE_CREATE_KEY_REUSED_COPY,
  INVOICE_REPLAY_TARGET_REMOVED_COPY,
  isInvoiceCreateKeyReused,
  isInvoiceReplayTargetRemoved,
  SALE_RECOVERY_COPY,
  saleRecovery,
  type SaleRecovery,
  type UnknownSale,
} from "@routeflow/types/sale-attempt";
import { SaleUnknownPanel } from "../../../../components/SaleUnknownPanel";
import { keptDraftCopy, keptDraftInvoiceId } from "../../../../lib/kept-draft-invoice";
import { QtyStepper } from "../../../../components/QtyStepper";
import { InlineCreateProductSheet } from "../../../../components/InlineCreateProductSheet";
import { ProductPickerSheet } from "../../../../components/ProductPickerSheet";
import { BoxedQtyBand } from "../../../../components/BoxedQtyBand";
import { InlineToast, useInlineToast } from "../../../../components/InlineToast";
import { ProductRow } from "../../../../components/ProductRow";
import { ScanOrderSheet } from "../../../../components/ScanOrderSheet";
import type { CreatedProduct } from "../../../../lib/api/products";
import { bumpScanOrder, nextFlash, trayRowsFrom, type ScanFlash } from "../../../../lib/scan-tray";
import {
  NO_PENDING_SCROLL,
  requestScroll,
  stepPendingScroll,
  type PendingScrollState,
} from "../../../../lib/pending-scroll";
import { isCatalogHeader, visibleCatalogRows, type CatalogRow } from "../../../../lib/visible-cart";
import { unlistedAffordancePlacement } from "../../../../lib/unlisted-affordance";
import { sanitizeIntInput } from "../../../../lib/qty";
import { safeTextErrorCopy } from "../../../../lib/safe-text-error-copy";
import { MONEY_INPUT_MAX_WIDTH } from "../../../../lib/row-layout";

/**
 * Standalone invoice composer for the mobile operator UI.
 *
 * Shares the new-order flow's parts (customer picker → catalog list with
 * inline steppers → review sheet → save) so the two builders stay identical:
 * ProductRow rows in a FlatList, ScanOrderSheet as the only scan entry point,
 * pending-scroll for scroll-to-added.
 *
 * Posts to POST /invoices (not from-order/partial) — for splitting an existing
 * order into invoices, use the order detail's "Split into invoice" entry.
 */

// Term constants + due-date math live in lib/invoice-terms.ts (shared with
// SplitInvoiceScreen and the invoice edit screen).

function toNumber(v: number | string | null | undefined): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

type Product = {
  id: string;
  name: string;
  sku?: string | null;
  /** Retail-unit code — scannable, so the local scan fast path must see it. */
  unitSku?: string | null;
  barcode?: string | null;
  unit?: string;
  pricePerUnit: number | string;
  priceTier2?: number | string | null;
  priceTier3?: number | string | null;
  priceTier4?: number | string | null;
  priceTier5?: number | string | null;
  category?: string | null;
  unitsPerBox?: number | null;
  parentProductId?: string | null;
  parent?: { id: string; name: string } | null;
  /** Regulated category this product belongs to — drives the van-sale gate's
   *  "a regulated item bills on its own invoice" check (WP4). */
  trackedCategoryId?: string | null;
};

// `unitPrice` is an optional one-time price override (the "discounted price").
// When unset, the catalog price is used. For boxed products it is the BOX price,
// matching the catalog price unit; computeLineSubtotal prorates pieces.
// Wave 2 exception fields (all optional, survive the sale-line helpers' ...prev):
// `discount` = flat $ off the line, `taxable` maps to the tenant tax rate at
// submit (web's exact model), `note` prints under the description on the PDF.

/**
 * An ad-hoc, non-catalog ("unlisted") invoice line: free-text description +
 * required price; never boxed. Serialised as `{ description, qty, unitPrice }`
 * (no productId). Keyed locally by a synthetic id.
 */
type UnlistedLine = { id: string; name: string; unitPrice: number; qty: number; taxable?: boolean };

function newLocalId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * The effective per-unit price for a line: the override, else the CUSTOMER's
 * catalog price (tier/customer-price resolved by the caller — this screen
 * previously always fell back to the LIST price, overbilling every tiered
 * customer on mobile-built invoices; the server takes unitPrice verbatim).
 */
function effectiveUnitPrice(
  line: InvoiceLineState | undefined,
  p: Product,
  catalogPrice?: number,
): number {
  return line?.unitPrice != null ? line.unitPrice : (catalogPrice ?? toNumber(p.pricePerUnit));
}

const productKey = (p: CatalogRow<Product>) => (isCatalogHeader(p) ? `hdr-${p.__header}` : p.id);

/** Separator label between the on-this-invoice section and the catalogue. */
function CatalogSectionLabel({ label }: { label: string }) {
  return (
    <View style={sectionStyles.wrap}>
      <Text style={sectionStyles.text}>{label.toUpperCase()}</Text>
      <View style={sectionStyles.rule} />
    </View>
  );
}

const sectionStyles = StyleSheet.create({
  wrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingTop: 6,
    paddingBottom: 2,
  },
  text: {
    fontSize: 11,
    fontFamily: "Inter_600SemiBold",
    color: ios.label2,
    letterSpacing: 0.6,
  },
  rule: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: ios.separator },
});

function RowSpacer() {
  return <View style={styles.rowSpacer} />;
}

export default function NewInvoiceScreen() {
  const router = useRouter();
  const [pickedCustomerId, setPickedCustomerId] = useState<string | null>(null);
  const [pickedCustomerName, setPickedCustomerName] = useState<string | null>(null);

  // `router.back()` is a silent no-op on web when this URL was opened
  // directly (empty history stack). Always have a fallback destination.
  const goBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/(operator)/(tabs)/invoices" as any);
  };

  if (!pickedCustomerId) {
    return (
      <SafeAreaView style={styles.safe} edges={["top", "left", "right"]}>
        <CustomerPicker
          onBack={goBack}
          onPick={(id, name) => {
            setPickedCustomerId(id);
            setPickedCustomerName(name);
          }}
        />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe} edges={["top", "left", "right"]}>
      <InvoiceComposer
        customerId={pickedCustomerId}
        customerName={pickedCustomerName}
        onBack={goBack}
        onChangeCustomer={() => {
          setPickedCustomerId(null);
          setPickedCustomerName(null);
        }}
        onSaved={(invoiceId, invoiceNumber) => {
          showToast(`Invoice ${invoiceNumber} created`);
          router.replace(`/(operator)/invoices/${invoiceId}` as any);
        }}
        onKeptDraft={(invoiceId, err) => {
          // Row 466: the invoice was created and only the send failed. Open it, never retry the create.
          showToast(keptDraftCopy(err)); // C-2: names a credit refusal
          router.replace(`/(operator)/invoices/${invoiceId}` as any);
        }}
        onOpenRecovery={(recovery) => {
          // Row 485: an unknown sale outcome. Look at what exists; push so the locked cart stays behind it.
          router.push(
            (recovery.kind === "invoice"
              ? `/(operator)/invoices/${recovery.id}`
              : recovery.kind === "order"
                ? `/(operator)/orders/${recovery.id}`
                : "/(operator)/(tabs)/orders") as any,
          );
        }}
      />
    </SafeAreaView>
  );
}

// ─── Customer picker ─────────────────────────────────────────────────────────

function CustomerPicker({
  onBack,
  onPick,
}: {
  onBack: () => void;
  onPick: (id: string, name: string) => void;
}) {
  const [search, setSearch] = useState("");
  const { data, isLoading } = useAdminCustomers({
    search: search.trim() || undefined,
    limit: 100,
  });
  const customers = data?.data ?? [];

  return (
    <>
      <NavBar inlineTitle="New invoice" leading={<NavBackButton label="Back" onPress={onBack} />} />
      <SearchBar placeholder="Search customers…" value={search} onChangeText={setSearch} />
      <ScrollView showsVerticalScrollIndicator={false}>
        {isLoading ? (
          <View style={styles.center}>
            <ActivityIndicator color={ios.brand} />
          </View>
        ) : customers.length === 0 ? (
          <View style={styles.center}>
            <Text style={styles.emptyText}>
              {search ? "No customers match." : "No customers yet."}
            </Text>
          </View>
        ) : (
          <View style={styles.customerList}>
            {customers.map((c, i) => (
              <Pressable
                key={c.id}
                style={[
                  styles.customerRow,
                  i > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: ios.separator,
                  },
                ]}
                onPress={() => onPick(c.id, c.businessName)}
              >
                <View style={styles.avatar}>
                  <Text style={styles.avatarText}>
                    {c.businessName
                      .split(/\s+/)
                      .filter(Boolean)
                      .slice(0, 2)
                      .map((w) => w[0]?.toUpperCase() ?? "")
                      .join("") || "?"}
                  </Text>
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.customerName} numberOfLines={1}>
                    {c.businessName}
                  </Text>
                  {c.contactName ? (
                    <Text style={styles.customerSub} numberOfLines={1}>
                      {c.contactName}
                    </Text>
                  ) : null}
                </View>
                <Ionicons name="chevron-forward" size={16} color={ios.gray[3]} />
              </Pressable>
            ))}
          </View>
        )}
      </ScrollView>
    </>
  );
}

// ─── Composer ────────────────────────────────────────────────────────────────

function InvoiceComposer({
  customerId,
  customerName,
  onBack,
  onChangeCustomer,
  onSaved,
  onKeptDraft,
  onOpenRecovery,
}: {
  customerId: string;
  customerName: string | null;
  onBack: () => void;
  onChangeCustomer: () => void;
  onSaved: (invoiceId: string, invoiceNumber: string) => void;
  /** The create committed but the send step failed: open the kept draft. */
  onKeptDraft: (invoiceId: string, err?: unknown) => void;
  /** Row 485: open the invoice, the order, or the recent orders for an unknown sale outcome. */
  onOpenRecovery: (recovery: SaleRecovery) => void;
}) {
  const [category, setCategory] = useState("All");
  // Row 485: while a sale's outcome is UNKNOWN the cart is locked; every line edit refuses (the ref is set the
  // moment the sale locks, ahead of the state that renders the panel).
  const saleLockRef = useRef(false);
  const [items, setItemsRaw] = useState<Record<string, InvoiceLineState>>({});
  const setItems: typeof setItemsRaw = (u) => {
    if (!saleLockRef.current) setItemsRaw(u);
  };
  const itemsRef = useRef(items); // the latest committed lines, for the pending-line scan/tap decision in addOne
  itemsRef.current = items;
  const qc = useQueryClient();
  // Ad-hoc lines not in the catalog (no productId on submit).
  const [unlisted, setUnlistedRaw] = useState<UnlistedLine[]>([]);
  const setUnlisted: typeof setUnlistedRaw = (u) => {
    if (!saleLockRef.current) setUnlistedRaw(u);
  };
  const [unlistedModalOpen, setUnlistedModalOpen] = useState(false);
  // Name to prefill the unlisted-item composer with (from an empty search).
  const [unlistedPrefill, setUnlistedPrefill] = useState("");
  const [scannedById, setScannedById] = useState<Record<string, Product>>({});
  const [scanOpen, setScanOpen] = useState(false);
  // Discard-confirm on the composer's own back button (this screen has no
  // FormSheet). The preceding CustomerPicker stage is intentionally left
  // unguarded — it renders before `items`/`unlisted` can hold anything, so
  // it has nothing to lose (RULINGS.md R4, discard-guard.ts doc).
  // `handleBack` itself is declared further below, once `saving` exists —
  // see the FormSheet.tsx choke-point fix (finding #1): this screen has no
  // FormSheet, so it must apply the same submitting-gated rule directly.
  const dirty = hasUnsavedInvoiceDraft({ items, unlisted });
  // Newest-first ids for the scan tray + which row is flashing. Both are scan-UI
  // only: the invoice payload never reads them.
  const [scanOrder, setScanOrder] = useState<string[]>([]);
  const [scanFlash, setScanFlash] = useState<ScanFlash | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  // Scanned/typed code with no product match → prefills the inline create sheet.
  const [createCode, setCreateCode] = useState<string | null>(null);
  /** Scanned code with several substring matches → picker over the camera. */
  const [pickCode, setPickCode] = useState<string | null>(null);
  // POST /products is @Roles(OPERATOR) server-side, so offering "Create" to a
  // driver only earns them a 403. NewOrderScreen has always gated this; this
  // screen did not.
  const userRole = useAuthStore((s) => s.user?.role);
  const canCreateProducts = userRole === "OPERATOR" || userRole === "TENANT_ADMIN";
  const isStaff = isStaffRole(userRole); // only staff may sell by a unit (the server rejects any other role)
  // Scroll the just-added row into view. The target is kept as an ID and
  // re-resolved against whatever the list renders each pass — a cached row
  // offset goes stale the moment clearing the search swaps the rendered list.
  const listRef = useRef<FlatList<CatalogRow<Product>>>(null);
  const [pendingScroll, setPendingScroll] = useState<PendingScrollState>(NO_PENDING_SCROLL);
  const { toast, show: showInline, dismiss: dismissInline } = useInlineToast();
  const [terms, setTerms] = useState(DEFAULT_TERMS);
  // Business date of the invoice (YYYY-MM-DD); blank = today, stamped server-side.
  const [issueDate, setIssueDate] = useState("");
  const [dueDate, setDueDate] = useState(() => dueDateFor("", DEFAULT_TERMS));
  const [send, setSend] = useState(false);
  // Invoice-level money + header fields (Wave 2). Null money = unset.
  const [invDiscount, setInvDiscount] = useState<number | null>(null);
  const [shippingFee, setShippingFee] = useState<number | null>(null);
  const [referenceNumber, setReferenceNumber] = useState("");
  const [subject, setSubject] = useState("");
  // C-5: the customer notes, seeded once from the business default as on web.
  const [notes, setNotes] = useState("");
  // B1579: once the field held text (seeded or typed) a later clear sends "" so the server stores no note.
  const heldNotesRef = useRef(false);
  const setNotesText = useCallback((v: string) => {
    heldNotesRef.current = heldNotesText(heldNotesRef.current, v);
    setNotes(v);
  }, []);
  // #1529 (SA-517 PR-B): web's opt-in deposit schedule — standalone invoices only (the van-sale
  // DTO has no deposit fields, as on web). No tenant/customer default is prefilled.
  const [depositOpen, setDepositOpen] = useState(false);
  const [depositPercent, setDepositPercent] = useState<number | null>(null);
  const [depositDueDate, setDepositDueDate] = useState("");

  // ── Van-sale mode (WP4, PR-4) ─────────────────────────────────────────────
  // "Delivered today?" — default YES, the common van-sale case. Whether this
  // actually collapses into POST /orders/sell is decided by saleModeGate below;
  // this is just the operator's stated intent.
  const [deliveredNow, setDeliveredNow] = useState(true);
  // "Touched" flags for the header fields the sale gate disqualifies on — dirty
  // means the operator EDITED the field, not that its current value happens to
  // differ from the default (a from-order invoice has none of these set).
  const [touchedDueDate, setTouchedDueDate] = useState(false);
  const [touchedTerms, setTouchedTerms] = useState(false);
  const [touchedReference, setTouchedReference] = useState(false);
  const [touchedSubject, setTouchedSubject] = useState(false);

  // Tenant tax rate (a PERCENT in settings → fraction on the wire, web's exact
  // mapping) and the customer's exempt flag, which zeroes ALL tax server-side —
  // the preview must match or the operator quotes a total the invoice won't have.
  const { data: settings } = useBusinessSettings();
  const didSeedNotesRef = useRef(false);
  useEffect(() => {
    runInvoiceNotesSeed(didSeedNotesRef, notes, settings, setNotesText);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seed once, when the settings really arrive (web's rule)
  }, [settings]);
  const customerQuery = useAdminCustomer(customerId);
  const { data: pickedCustomer } = customerQuery;
  const isTaxExempt = !!pickedCustomer?.isTaxExempt;
  // C-9: open on the term the server itself would pick (the customer's default, else the business default), as web
  // does, so a Net 15 customer is not billed Net 30. Never over a term the operator picked or a due date they typed.
  const { data: invoiceSettings } = useInvoiceSettings();
  const seededTerms = defaultTermsFor(
    pickedCustomer?.defaultPaymentTerms,
    invoiceSettings?.defaultTerms,
  );
  useEffect(() => {
    if (touchedTerms || touchedDueDate) return;
    setTerms(seededTerms);
    setDueDate(dueDateFor(issueDate, seededTerms));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-seed only when the defaults resolve
  }, [seededTerms]);
  // Customer pricing (parity with NewOrderScreen/web): per-product tier
  // overrides first, then the customer's own tier ladder. Without this the
  // invoice builder billed LIST to everyone.
  const pricesQuery = useCustomerPrices(customerId ?? "");
  const { data: customerPrices } = pricesQuery;
  const customerTier = customerTierFor(undefined, (pickedCustomer as any)?.pricingTier);
  const cpMap = useMemo(() => {
    const m = new Map<string, number | null>();
    for (const cp of customerPrices ?? []) m.set(cp.productId, cp.pricingTier);
    return m;
  }, [customerPrices]);
  // S19b slice D (SA-811a/813): billing's own customer price layer. Flag off: no request, every number is master's.
  const priceLayer = useCustomerPriceLayer(customerId);
  // W-741: a pick fails closed until the customer, their prices and the layer are read (else it prices at LIST).
  const pick = useCustomerPickGate(customerId, customerQuery, pricesQuery, priceLayer);
  const priceNotice = pick.notice.message ? pick.notice : null;
  const layerOf = priceLayer.layerOf;
  const effectiveTierFor = (id: string) => customerTierFor(cpMap.get(id), customerTier);
  const packPriceFor = (p: Product) => packLinePrice(p, effectiveTierFor(p.id), layerOf(p.id));
  const tierPriceFor = (p: Product) => packPriceFor(p).price;
  /** A unit line whose unit is in the layer carries the layer's price as its base (same line object otherwise). */
  const lineFor = <L extends { unitLabel?: string | null; unitBasePrice?: number }>(
    line: L,
    p: Product,
  ): L => withLayerBase(line, p, effectiveTierFor(p.id), layerOf(p.id));
  // #2696(c): the server's "special" — the tier it prices this product at is not tier 1.
  const isSpecialFor = (p: Product) => packPriceFor(p).isSpecial;
  /** This LINE's SPECIAL-ness: a unit line answers with its own layer row (a Can is not the pack). */
  const lineSpecialFor = (line: Parameters<typeof lineFor>[0], p: Product) =>
    lineIsSpecial(line, p, effectiveTierFor(p.id), layerOf(p.id));
  const tenantTaxRate = (Number(settings?.taxRate) || 0) / 100;
  // Rate the row toggles actually offer: hidden entirely for exempt customers.
  const taxRateFraction = isTaxExempt ? 0 : tenantTaxRate;

  // Regulated categories that bill on their OWN invoice — a SEPARATE_INVOICE
  // line can't ride the sale path (POST /orders/sell always creates ONE
  // invoice). Reuses the shipped tracked-categories hook, no new API surface.
  // NO `active` filter: `groupOrderLinesForInvoicing` looks categories up by id
  // with no active filter (invoices.service.ts), so a DEACTIVATED category with
  // products still assigned still splits server-side — the client set has to
  // match what the server actually groups on.
  // `isSuccess` matters: react-query hands back `undefined` both in flight AND
  // after a failure, and an empty id set would silently disarm gate rule 6.
  const { data: saleTrackedCategories, isSuccess: saleCategoriesLoaded } = useTrackedCategories();
  const separateInvoiceCategoryIds = useMemo(() => {
    const s = new Set<string>();
    for (const c of saleTrackedCategories ?? []) {
      if (c.invoiceTreatment === "SEPARATE_INVOICE") s.add(c.id);
    }
    return s;
  }, [saleTrackedCategories]);

  // Quiet by default — mirrors NewOrderScreen (see visibleCatalogRows): the
  // list shows what is ON the invoice, with the full catalogue one tap away,
  // because accepting a scan clears the search box and used to snap the list
  // back to hundreds of rows. Declared ABOVE useProductSearch so the hook can
  // read it — it used to sit 273 lines below its reader, a TDZ ReferenceError
  // waiting to happen once the hook actually consumed it.
  const [browsing, setBrowsing] = useState(false);
  // Debounced, server-filtered, paged — replaces the `limit: 0` fetch-all.
  // See NewOrderScreen and lib/use-product-search.ts.
  const {
    search,
    setSearch,
    searchTerm,
    products,
    isLoading: productsLoading,
    isSearching,
    isPlaceholder,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useProductSearch<Product>({ category, browsing });

  const productById = useMemo(
    () => mergeProductIndex<Product>(products, scannedById),
    [products, scannedById],
  );

  const addOne = (
    id: string,
    snapshot?: Product,
    level: SellLevel = "BOX",
    dflt?: boolean,
    viaRow?: boolean,
    code?: string,
  ): boolean => {
    if (pick.refusal) return (showToast(pick.refusal), false);
    const p = snapshot ?? productById.get(id);
    const upb = Number(p?.unitsPerBox ?? 0);
    // #2865: the add decision is the pure `applyAddToItems` (lib/pending-unit-adapter): refused while the line is pending -> false.
    const input = { id, level, dflt, viaRow, code, role: userRole, upb };
    if (!reserveAdd(itemsRef, input)) return false; // moves the ref forward: a same-render second add sees this one (B992)
    setItems((m) => applyAddToItems(m, input));
    // Retain a snapshot for EVERY added line, not just scanned ones — see
    // NewOrderScreen.addOne. A row added by TAPPING it dropped out of the
    // total as soon as the page changed underneath.
    if (p) {
      setScannedById((m) => (id in m ? m : { ...m, [id]: p }));
    }
    return true;
  };

  const upbNum = (id: string) => Number(productById.get(id)?.unitsPerBox ?? 0);
  const removeOne = (id: string) =>
    setItems((m) =>
      m[id]
        ? editItemLine(m, id, "increment", (prev) =>
            stepLineQty(prev, -1, upbNum(id) > 1, upbNum(id)),
          )
        : m,
    );

  const setBoxes = (id: string, boxes: number) =>
    setItems((m) => editItemLine(m, id, "qty", (prev) => setLineBoxes(prev, boxes, upbNum(id))));

  const setPieces = (id: string, pieces: number) =>
    setItems((m) => editItemLine(m, id, "qty", (prev) => setLinePieces(prev, pieces, upbNum(id))));

  /** Total unit count for a case-packed line, re-split into cases + loose. */
  const setUnits = (id: string, units: number) =>
    setItems((m) => editItemLine(m, id, "unit", (prev) => setLineUnits(prev, units, upbNum(id))));

  const setQty = (id: string, qty: number) =>
    setItems((m) => editItemLine(m, id, "qty", (prev) => setLineQty(prev, qty)));

  /** Apply a `UnitPickerRow` choice (lib/invoice-unit-pick: Box / Piece stay pack lines, a level is a unit line). */
  const setUnitLabel = (id: string, option: UnitOption) =>
    setItems((m) =>
      m[id]
        ? { ...m, [id]: chooseInvoiceUnit(m[id], option, productById.get(id)?.unitsPerBox) }
        : m,
    );
  // SA nit (b): the unit's own tier-1 price off the ladder the resolver just fetched (undefined until it is cached).
  const unitListPriceFor = (id: string, label: string): number | undefined => {
    const units = qc.getQueryData<ProductUnitLevel[]>(productUnitsKey(id));
    const product = productById.get(id);
    if (!units || !product) return undefined;
    try {
      return buildUnitOptions(product, units).find((o) => o.value === label)?.listPrice;
    } catch {
      return undefined; // a ladder that will not build leaves the pack fallback, as before
    }
  };
  // SA-626c: a flagged line holds its default unit from the moment it is added, never only once a sheet mounts.
  const { resolveBeforeSubmit: resolveDefaultUnits, statusFor: unitStatusFor } =
    useDefaultUnitResolver(
      items,
      // a factor-1 Piece default on a boxed product must stay a pack line; a resolved unit line learns its list price
      (fn) =>
        setItems((m) =>
          withUnitListPrices(
            normalizeInvoiceUnitLines(fn(m), (id) => productById.get(id)),
            unitListPriceFor,
          ),
        ),
      isStaff,
      (id) => productById.get(id),
      effectiveTierFor,
    );
  const anyUnitLoading = anyLineLoading(items, unitStatusFor); // Create waits only while a line is LOADING (#2865)

  const removeLine = (id: string) =>
    setItems((m) => {
      const next = { ...m };
      delete next[id];
      return next;
    });

  // Set (or clear) a one-time price override for a line. Empty/invalid clears it.
  const setLinePrice = (id: string, value: number | null) =>
    setItems((m) =>
      m[id]
        ? editItemLine(m, id, "price", (prev) => {
            if (value == null || value < 0) {
              const { unitPrice: _drop, priceSource: _dropSource, ...rest } = prev;
              delete rest.overrideReason;
              return rest;
            }
            return { ...prev, unitPrice: value };
          })
        : m,
    );
  const setLineReason = (id: string, overrideReason: string) =>
    setItems((m) => (m[id] ? { ...m, [id]: { ...m[id], overrideReason } } : m));

  // Flat $ off one line (comes off BEFORE tax). Empty/invalid clears it.
  const setLineDiscount = (id: string, value: number | null) =>
    setItems((m) => {
      const prev = m[id];
      if (!prev) return m;
      if (value == null || value <= 0) {
        const { discount: _drop, ...rest } = prev;
        return { ...m, [id]: rest };
      }
      return { ...m, [id]: { ...prev, discount: value } };
    });

  const toggleLineTaxable = (id: string) =>
    setItems((m) => (m[id] ? { ...m, [id]: { ...m[id], taxable: !m[id].taxable } } : m));

  const setLineNote = (id: string, note: string) =>
    setItems((m) => (m[id] ? { ...m, [id]: { ...m[id], note } } : m));

  const toggleLineNote = (id: string) =>
    setItems((m) => (m[id] ? { ...m, [id]: { ...m[id], noteOpen: !m[id].noteOpen } } : m));

  // ── Unlisted (ad-hoc, non-catalog) line helpers ──────────────────────────
  const addUnlisted = (name: string, unitPrice: number, qty: number) =>
    setUnlisted((u) => [...u, { id: newLocalId(), name: name.trim(), unitPrice, qty }]);
  const updateUnlistedQty = (id: string, qty: number) =>
    setUnlisted((u) =>
      qty <= 0 ? u.filter((x) => x.id !== id) : u.map((x) => (x.id === id ? { ...x, qty } : x)),
    );
  const updateUnlistedPrice = (id: string, value: number | null) =>
    setUnlisted((u) => {
      const price = value == null || value < 0 ? 0 : value;
      return u.map((x) => (x.id === id ? { ...x, unitPrice: price } : x));
    });
  const toggleUnlistedTaxable = (id: string) =>
    setUnlisted((u) => u.map((x) => (x.id === id ? { ...x, taxable: !x.taxable } : x)));
  const removeUnlisted = (id: string) => setUnlisted((u) => u.filter((x) => x.id !== id));

  /** Newest scanned line to the top of the tray, and flash it. */
  const bumpScanned = (id: string) => {
    setScanOrder((order) => bumpScanOrder(order, id));
    setScanFlash((prev) => nextFlash(prev, id));
  };

  // Cross-mechanism scan-accept guard (F30 open interleavings A/A'/B —
  // RULINGS.md, design/scan-guard.json): a search-box submit dispatched on a
  // stale render must read the CURRENT term, not the one captured when the
  // handler closure was built, and a single physical scan must yield exactly
  // one add whether the camera or the settled-search effect resolves it
  // first. `clearSearch` writes the ref SYNCHRONOUSLY, before the re-render
  // that empties `search` lands, so a submit fired in that gap no-ops instead
  // of resubmitting the code that was just accepted.
  const searchTermRef = useRef("");
  searchTermRef.current = searchTerm;
  const clearSearch = () => {
    searchTermRef.current = "";
    setSearch("");
  };
  const scanGuardRef = useRef(createScanAcceptGuard<Product>());

  /**
   * Land a resolved product on the invoice. In scan mode the tray row IS the
   * confirmation, so no banner and no search reset (which would swap the list
   * out from under the operator mid-scan); ScanOrderSheet owns the haptic.
   */
  const finishAccept: ScanLadderDeps<Product>["accept"] = (product, level, opts) => {
    if (pick.refusal) return refusedScanOutcome(scanOpen, pick.refusal); // W-741: ONE message, the gate's
    if (!addOne(product.id, product, level, opts?.startOnDefault, false, opts?.code))
      return refusedScanOutcome(scanOpen); // a refused scan: not counted, not "Added", ONE message
    bumpScanned(product.id);
    // Never set the search box to the scanned code — see NewOrderScreen: the
    // barcode endpoint resolves codes the text search cannot match.
    clearSearch();
    const label =
      level === "UNIT" && Number(product.unitsPerBox ?? 0) > 1
        ? `Added 1 loose · ${displayName(product)}`
        : `Added ${displayName(product)}`;
    if (scanOpen) return; // the tray row is the confirmation
    setPendingScroll((s) => requestScroll(s, product.id));
    return { feedback: { kind: "added", text: label } };
  };

  // units_v1 (SA-085h LOW): a PIECE-barcode hit on an already unit-sold line would add a
  // whole unit, not one loose piece — confirm rather than silently adding a large jump.
  const acceptScannedProduct: ScanLadderDeps<Product>["accept"] = (product, level, ao) => {
    const label = items[product.id]?.unitLabel;
    if (!needsUnitLabelConfirm(level, product, label)) return finishAccept(product, level, ao);
    const onYes = () => {
      const o = finishAccept(product, level, ao);
      if (o?.feedback?.kind === "added") showInline(o.feedback.text);
    };
    confirm(`Add 1 ${label}?`, `${displayName(product)} is sold by ${label}.`, onYes, {
      confirmText: `Add 1 ${label}`,
    });
  };

  // Continuous-scan handler: the scan sheet stays open between items; only the
  // create-product hand-off (and Done) closes it. Shared ladder — see
  // lib/scan-ladder for why an ambiguous hit opens a picker instead of taking
  // matches[0], and why a miss must never close the scanner.
  const handleBarcodeScanned = makeScanHandler<Product>({
    // Getter, not the array value: page 1 is no longer preloaded (the
    // catalogue fetch is gated on a term or Browse — see
    // lib/use-product-search.ts), so reading `productById` keeps the local
    // fast path useful for every line already on the invoice (a re-scan of
    // the same SKU for a second case), not just whatever the current page
    // happens to hold.
    products: () => Array.from(productById.values()),
    accept: acceptScannedProduct,
    // Forward the ladder's abort signal — without it a lookup that blows the
    // scan deadline keeps running and still adds the line (F30 / R2).
    resolve: (c, signal) => resolveProductByCode<Product>(c, signal),
    onAmbiguous: setPickCode,
    onCreate: canCreateProducts ? setCreateCode : undefined,
    acceptGuard: scanGuardRef.current,
  });

  // Wedge-scanner path — mirrors NewOrderScreen exactly (see its comment for
  // the full reasoning): Enter-as-scan for terminator scanners, settled
  // exact-match auto-add for the rest. Both gated on looksLikeScanCode so a
  // typed NAME search never auto-adds.
  // Wedge-submit: the search field is cleared SYNCHRONOUSLY on every SCAN
  // submit (never on a typed name) — mirrors NewOrderScreen exactly (see its
  // comment) — and a burst arriving
  // mid-resolve is buffered, never dropped, never concatenated (REG-B193). The
  // handler's busy/queue state has to survive re-renders, so it's built ONCE
  // via a ref; a "latest deps" ref keeps it pointed at the current
  // searchTerm/handleBarcodeScanned/showInline closures instead of the ones
  // captured on the render that built it.
  const wedgeDepsRef = useRef<{ scan: (code: string) => Promise<void>; clearSearch: () => void }>({
    scan: async () => undefined,
    clearSearch: () => undefined,
  });
  wedgeDepsRef.current = {
    scan: (code) =>
      runWedgeSubmit({
        term: code,
        scan: handleBarcodeScanned,
        clearSearch,
        showInline,
      }),
    clearSearch,
  };
  const wedgeSubmitRef = useRef(
    createWedgeSubmitHandler({
      scan: (code) => wedgeDepsRef.current.scan(code),
      clearSearch: () => wedgeDepsRef.current.clearSearch(),
    }),
  );
  // Reads the REF, not the render-scope `searchTerm`: a native submit
  // dispatched against the last committed props (before clearSearch()'s
  // re-render lands) would otherwise resubmit the code the effect just
  // accepted — F30 open interleaving C.
  const handleSearchSubmit = () => wedgeSubmitRef.current(searchTermRef.current);

  // Settled exact-match auto-add (no-terminator scanners): a per-scan ATTEMPT
  // — not a time window — decides whether a settle may fire (REG-B201); see
  // NewOrderScreen's comment for why a window can't tell "already added" from
  // "a background refetch re-settled", and why the attempt has to END when the
  // field clears (otherwise a deliberate re-scan of the same item is eaten).
  const autoAddAttemptRef = useRef(createScanAttempt());
  useEffect(() => {
    const code = searchTerm.trim();
    if (!looksLikeScanCode(code)) {
      autoAddAttemptRef.current.end();
      return;
    }
    if (isSearching) return;
    const { match } = findExactScanMatch(code, products);
    if (!match) return;
    if (!autoAddAttemptRef.current.shouldAutoAdd(code)) return;
    const level = resolveScanSellLevel(match, levelsForScan(code, match));
    if (!scanGuardRef.current.offer(code, match, level)) return;
    const outcome = acceptScannedProduct(match, level, scanAcceptOpts(code, match));
    if (outcome?.feedback?.kind === "added") showInline(outcome.feedback.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchTerm, products, isSearching]);

  // Create-on-miss: overlays the invoice builder (never navigates away) so the
  // in-progress invoice is preserved; the new product lands in the cart.
  const handleInlineCreated = (product: CreatedProduct) => {
    const snapshot: Product = {
      id: product.id,
      name: product.name,
      sku: product.sku ?? null,
      barcode: product.barcode ?? null,
      unit: product.unit,
      pricePerUnit: product.pricePerUnit,
      category: product.category ?? null,
      unitsPerBox: product.unitsPerBox ?? null,
      parentProductId: product.parentProductId ?? null,
      parent: null,
    };
    if (!addOne(product.id, snapshot)) return; // a refused add: not counted, no scroll
    bumpScanned(product.id);
    setPendingScroll((s) => requestScroll(s, product.id));
    setCreateCode(null);
    showInline(`Added ${displayName(snapshot, products)}`);
  };

  // Chips from the tenant's distinct categories — a 50-row page can't enumerate them.
  const { data: tenantCategories } = useProductCategories();
  const categoryChips = useMemo(
    () => [{ label: "All" }, ...(tenantCategories ?? []).map((label) => ({ label }))],
    [tenantCategories],
  );

  const visible = useMemo(
    () =>
      visibleCatalogRows<Product>({
        base: products,
        cartIds: Object.keys(items),
        lookup: (id) => productById.get(id),
        browsing,
        searchTerm,
      }),
    [products, searchTerm, items, productById, browsing],
  );
  const filtered: CatalogRow<Product>[] = visible.rows;

  // Resolve a queued scroll against the ids the list renders THIS pass. A
  // just-scanned product is often absent for a render or two while it refetches.
  useEffect(() => {
    if (!pendingScroll.targetId) return;
    const { state, scrollIndex } = stepPendingScroll(
      pendingScroll,
      filtered.map((p) => (isCatalogHeader(p) ? `hdr-${p.__header}` : p.id)),
    );
    if (scrollIndex == null) return;
    setPendingScroll(state);
    listRef.current?.scrollToIndex({ index: scrollIndex, viewPosition: 0.12, animated: true });
  }, [pendingScroll, filtered]);

  // The exact line set fed to computeInvoiceTotals below — ALSO fed verbatim to
  // saleModeGate (WP4). The gate's equality assertion is only meaningful when
  // both the preview and the gate see the identical lines; building them twice
  // (even from the same inputs) would risk the two silently drifting apart.
  const { invoiceLines, totalItems, lineCount, hasSeparateInvoiceCategoryLine } = useMemo(() => {
    const lines: InvoiceTotalsLine[] = [];
    const catalogQtys: number[] = [];
    let totalItems = 0;
    let hasSeparateInvoiceCategoryLine = false;
    for (const [id, line] of Object.entries(items)) {
      const p = productById.get(id);
      if (!p) continue;
      const qty = effectiveQty(line, p.unitsPerBox);
      if (qty <= 0) continue;
      totalItems += qty;
      catalogQtys.push(qty);
      if (p.trackedCategoryId && separateInvoiceCategoryIds.has(p.trackedCategoryId)) {
        hasSeparateInvoiceCategoryLine = true;
      }
      lines.push(
        invoiceTotalsLine(lineFor(line, p), p.unitsPerBox, tierPriceFor(p), taxRateFraction),
      );
    }
    // Unlisted lines: never boxed, simple unitPrice × qty.
    for (const u of unlisted) {
      if (u.qty <= 0) continue;
      totalItems += u.qty;
      lines.push({
        unitPrice: u.unitPrice,
        qty: u.qty,
        taxRate: u.taxable ? taxRateFraction : 0,
      });
    }
    // row 440: the header and footer count LINES; the piece total stays the Create gate
    const lineCount = invoiceLineCount(catalogQtys, unlisted);
    return { invoiceLines: lines, totalItems, lineCount, hasSeparateInvoiceCategoryLine };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    items,
    productById,
    unlisted,
    taxRateFraction,
    cpMap,
    customerTier,
    separateInvoiceCategoryIds,
    priceLayer.data,
    customerId,
  ]);

  // Full money preview through lib/invoice-totals — the same formula the server
  // runs, so the footer/review totals equal the saved invoice to the cent.
  const totals = useMemo(
    () =>
      computeInvoiceTotals({
        lines: invoiceLines,
        discount: invDiscount ?? 0,
        shippingFee: shippingFee ?? 0,
        isTaxExempt,
        discountBase: newDocumentDiscountBase(), // SA-1141 R7: a new invoice is stamped "now"
      }),
    [invoiceLines, invDiscount, shippingFee, isTaxExempt],
  );
  const total = totals.total;

  // Any unlisted line the operator hasn't finished filling in yet — can't ride
  // the sale path (POST /orders/sell requires a real name + price per item).
  const hasUnlistedInvalid = useMemo(
    () => unlisted.some((u) => u.name.trim() === "" || u.unitPrice <= 0),
    [unlisted],
  );

  // The gate's input — pure, no network. Fed the SAME `invoiceLines` array as
  // `totals` above (see lib/sale-mode.ts for the full rule set and the final
  // total-equality assertion that is the real safety net). Hoisted so the gate
  // can also be re-run at a hypothetical control position below.
  const saleGateInput = useMemo(
    () => ({
      lines: invoiceLines,
      hasUnlistedInvalid,
      invDiscount: invDiscount ?? 0,
      shippingFee: shippingFee ?? 0,
      isTaxExempt,
      taxRateFraction,
      touched: {
        dueDate: touchedDueDate,
        terms: touchedTerms,
        reference: touchedReference,
        subject: touchedSubject,
      },
      sendNowOn: send,
      deliveredNow,
      hasSeparateInvoiceCategoryLine,
    }),
    [
      invoiceLines,
      hasUnlistedInvalid,
      invDiscount,
      shippingFee,
      isTaxExempt,
      taxRateFraction,
      touchedDueDate,
      touchedTerms,
      touchedReference,
      touchedSubject,
      send,
      deliveredNow,
      hasSeparateInvoiceCategoryLine,
    ],
  );

  const saleGate = useMemo(() => saleModeGate(saleGateInput), [saleGateInput]);

  // Ineligibility the gate itself can't see, layered on top of it. Both are
  // independent of the "Delivered today?" / Send controls, so they also decide
  // whether that control stays tappable (see `saleControlEnabled`).
  //  - saleModeGate deliberately leaves `hasUnlistedInvalid` unenforced — its
  //    own doc comment makes this the CALLER's call. It has to be one here: an
  //    unlisted line with a real price but no name still counts toward the
  //    previewed total above, but the submit path below drops it (a nameless
  //    line can't go on the wire), which would silently undercharge an
  //    "eligible" sale.
  //  - Rule 6 needs the tracked categories to have actually loaded. Until then
  //    `separateInvoiceCategoryIds` is empty and the rule can't fire, so an
  //    unresolved/failed fetch has to fail CLOSED — otherwise a
  //    SEPARATE_INVOICE line rides the sale path and the server splits it into
  //    sibling invoices that match neither the preview nor the success handler.
  const saleExtraReasons = useMemo(() => {
    const reasons: string[] = [];
    if (hasUnlistedInvalid) reasons.push("an unlisted item needs a name and price");
    if (!saleCategoriesLoaded) reasons.push("regulated categories haven't loaded yet");
    return reasons;
  }, [hasUnlistedInvalid, saleCategoriesLoaded]);

  const saleMode = useMemo(() => {
    if (saleExtraReasons.length === 0) return saleGate;
    const reasons = saleGate.eligible ? [] : saleGate.reasons;
    return { eligible: false as const, reasons: [...reasons, ...saleExtraReasons] };
  }, [saleGate, saleExtraReasons]);

  // Whether the "Delivered today?" control may be operated. It must NOT disable
  // itself for an ineligibility it produced: rule 5 ("sending now without
  // delivery") is a function of this control's own value, so disabling on it
  // would strand the operator on "No" with no way back to "Yes". Re-run the
  // gate at the control's clean position (delivered + not sending) — only a
  // CART-level problem locks the control.
  const saleControlEnabled = useMemo(
    () =>
      saleExtraReasons.length === 0 &&
      saleModeGate({ ...saleGateInput, deliveredNow: true, sendNowOn: false }).eligible,
    [saleGateInput, saleExtraReasons],
  );

  // Newest-first "invoice so far" for the scan tray. Same inputs as the total
  // memo, so the tray and the footer cannot disagree.
  const trayRows = useMemo(
    () =>
      trayRowsFrom({
        items,
        unlisted,
        scanOrder,
        lookup: (id) => productById.get(id),
        priceFor: (p, rawLine) => {
          const full = productById.get(p.id);
          const line = full ? lineFor(rawLine, full) : rawLine;
          return full ? unitPriceBase(line, tierPriceFor(full)) : 0;
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, unlisted, scanOrder, productById, cpMap, customerTier, priceLayer.data, customerId],
  );

  /**
   * Catalog rows and tray rows are memoized, so their callbacks must keep a
   * stable identity or every row re-renders on each scan. This ref always holds
   * the current render's closures behind that stable identity.
   */
  const rowActions = {
    add: (id: string) => addOne(id, undefined, "BOX", true, true),
    remove: removeOne,
    setQty,
    setBoxes,
    setPieces,
    setUnits,
    removeLine,
    isUnlisted: (id: string) => unlisted.some((u) => u.id === id),
    unlistedQty: (id: string) => unlisted.find((u) => u.id === id)?.qty ?? 0,
    updateUnlistedQty,
    removeUnlisted,
    unitsPerBox: (id: string) => Number(productById.get(id)?.unitsPerBox ?? 0),
    // Owner ask: after CHOOSING the searched item, the field clears. Only on
    // the row's first Add (not stepper increments — the settled list must not
    // swap mid-repeat-tap); the added row survives the swap back to the
    // catalogue because cart lines are pinned (withCartRows), and the pending
    // scroll brings it into view at its new position.
    pickedFromSearch: (id: string) => {
      if (!searchTerm) return;
      setSearch("");
      setPendingScroll((s) => requestScroll(s, id));
    },
  };
  const actionsRef = useRef(rowActions);
  actionsRef.current = rowActions;

  const onRowAdd = useCallback((id: string) => {
    if (actionsRef.current.add(id)) actionsRef.current.pickedFromSearch(id); // W-741: a refused add keeps the search
  }, []);
  const onRowIncrement = useCallback((id: string) => actionsRef.current.add(id), []);
  const onRowDecrement = useCallback((id: string) => actionsRef.current.remove(id), []);
  const onRowChangeQty = useCallback(
    (id: string, n: number) => actionsRef.current.setQty(id, n),
    [],
  );
  const onRowChangeBoxes = useCallback(
    (id: string, n: number) => actionsRef.current.setBoxes(id, n),
    [],
  );
  const onRowChangePieces = useCallback(
    (id: string, n: number) => actionsRef.current.setPieces(id, n),
    [],
  );
  const openReview = useCallback(() => setReviewOpen(true), []);
  const openUnlistedModal = useCallback((prefill: string) => {
    setUnlistedPrefill(prefill);
    setUnlistedModalOpen(true);
  }, []);

  // Tray steppers hand back a TOTAL unit count; a case-packed line has to go
  // through setLineUnits so the cases/loose split is re-derived from it.
  const onTrayChangeQty = useCallback((id: string, qty: number) => {
    const a = actionsRef.current;
    if (a.isUnlisted(id)) a.updateUnlistedQty(id, qty);
    else if (a.unitsPerBox(id) > 1) a.setUnits(id, qty);
    else a.setQty(id, qty);
  }, []);
  const onTrayIncrement = useCallback((id: string) => {
    const a = actionsRef.current;
    if (a.isUnlisted(id)) a.updateUnlistedQty(id, a.unlistedQty(id) + 1);
    else a.add(id);
  }, []);
  const onTrayDecrement = useCallback((id: string) => {
    const a = actionsRef.current;
    if (a.isUnlisted(id)) a.updateUnlistedQty(id, a.unlistedQty(id) - 1);
    else a.remove(id);
  }, []);
  const onTrayRemove = useCallback((id: string) => {
    const a = actionsRef.current;
    if (a.isUnlisted(id)) a.removeUnlisted(id);
    else a.removeLine(id);
  }, []);

  // Boxed rows have variable height, so there's no getItemLayout to make
  // scrollToIndex exact — estimate, then retry once the cells have laid out.
  const scrollRetryRef = useRef(false);
  const onScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      listRef.current?.scrollToOffset({
        offset: Math.max(0, info.averageItemLength * info.index),
        animated: true,
      });
      if (scrollRetryRef.current) return;
      scrollRetryRef.current = true;
      requestAnimationFrame(() => {
        scrollRetryRef.current = false;
        listRef.current?.scrollToIndex({ index: info.index, viewPosition: 0.12, animated: true });
      });
    },
    [],
  );

  /**
   * An added case-packed row keeps exactly three controls: a case stepper, the
   * resulting split + line total, and a way into the review sheet, which owns
   * the full per-line editor (price override, loose units).
   */
  const renderProduct = useCallback(
    ({ item: p }: { item: CatalogRow<Product> }) => {
      if (isCatalogHeader(p)) return <CatalogSectionLabel label={p.label} />;
      const line = items[p.id];
      const qty = line ? effectiveQty(line, p.unitsPerBox) : 0;
      const price = line
        ? unitPriceBase(lineFor(line, p), tierPriceFor(p))
        : pick.shown(p.id, packPriceFor(p)); // SA-882: "…" until the gate opens
      const band =
        line && qty > 0 && Number(p.unitsPerBox ?? 0) > 1 && !line.unitLabel ? (
          <BoxedQtyBand
            line={line}
            unitsPerBox={Number(p.unitsPerBox)}
            unit={p.unit}
            unitPrice={effectiveUnitPrice(line, p, tierPriceFor(p))}
            productName={displayName(p)}
            onChangeBoxes={(n) => onRowChangeBoxes(p.id, n)}
            onChangePieces={(n) => onRowChangePieces(p.id, n)}
            onEdit={openReview}
          />
        ) : null;

      return (
        <ProductRow
          id={p.id}
          name={displayName(p)}
          sku={p.sku}
          unit={p.unit}
          unitsPerBox={p.unitsPerBox}
          price={price}
          listPrice={toNumber(p.pricePerUnit)}
          qty={qty}
          unitLabel={line?.unitLabel}
          onAdd={onRowAdd}
          onChangeQty={onRowChangeQty}
          onIncrement={onRowIncrement}
          onDecrement={onRowDecrement}
        >
          {band}
        </ProductRow>
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      items,
      cpMap,
      customerTier,
      pick.gate.blockPick,
      onRowAdd,
      onRowChangeQty,
      onRowIncrement,
      onRowDecrement,
      onRowChangeBoxes,
      onRowChangePieces,
      openReview,
    ],
  );

  const createMut = useCreateInvoice();
  const createSaleMut = useCreateSale();
  const rw = useRestrictionWarningRetry(); // row 510: staff warning + override dialog
  const [saleKey] = useState(createSaleAttemptKey); // row 485: one Idempotency-Key per sale attempt
  // Set while the sale's outcome is UNKNOWN: the cart is locked behind SaleUnknownPanel.
  const [saleUnknown, setSaleUnknown] = useState<UnknownSale | null>(null);
  const lastSaleRef = useRef<CreateSaleDto | null>(null);
  // The pending-unit gate in onSave awaits before either request starts; `settling` covers that gap.
  const [settling, setSettling] = useState(false);
  const saving = createMut.isPending || createSaleMut.isPending || settling;
  // A recorded sale already moved stock and issued an invoice. If we ever fail
  // to navigate away from it (see the sale onSuccess below) the builder stays
  // mounted with the whole cart intact — latch the Create button off so a
  // missed toast can't become a second order, a second stock deduction and a
  // second issued invoice.
  const [saleRecorded, setSaleRecorded] = useState(false);
  // D-5 (SA-813 M3): Create stays disabled until every line's price is confirmed by the layer read.
  const layerGate = priceLayerGate(
    priceLayer,
    Object.keys(items),
    (id) => productById.get(id)?.name ?? id,
  );
  const baseOk = totalItems > 0 && !saving && !anyUnitLoading && !saleRecorded && !saleUnknown;
  const canSave = baseOk && !pick.blocksSave(items) && !layerGate.blocked;

  // No FormSheet on this screen, so it applies the same choke-point rule as
  // FormSheet.tsx's handleCancel directly: never prompt "Discard invoice?"
  // while a create/sale request is in flight (finding #1).
  const handleBack = () => {
    if (shouldConfirmDiscard(dirty, saving)) {
      confirm("Discard invoice?", "The lines on this invoice will be lost.", onBack, {
        confirmText: "Discard",
        destructive: true,
      });
      return;
    }
    onBack();
  };

  const onTermsChange = (t: string) => {
    setTerms(t);
    setDueDate(dueDateFor(issueDate, t));
    setTouchedTerms(true);
  };

  const onIssueDateChange = (v: string) => {
    setIssueDate(v);
    setDueDate(dueDateAfterIssueChange(v, terms, dueDate));
  };

  const onDueDateChange = (v: string) => {
    const next = afterDueDateTyped(v);
    setTerms(next.terms);
    setDueDate(next.dueDate);
    setTouchedDueDate(true);
  };

  const onReferenceNumberChange = (v: string) => {
    setReferenceNumber(v);
    setTouchedReference(true);
  };

  const onSubjectChange = (v: string) => {
    setSubject(v);
    setTouchedSubject(true);
  };

  /**
   * The server dropped a unit from a product's ladder after it was picked: say so, refresh the
   * ladders (staleTime 0, so the picker stops offering it) and move those lines onto the pack,
   * converted by pieces so the count is kept (row 458).
   */
  const onUnitNotOffered = async (title: string) => {
    alertInfo(title, UNIT_NOT_OFFERED_MESSAGE);
    const ids = Object.entries(itemsRef.current)
      .filter(([, l]) => l.unitLabel)
      .map(([id]) => id);
    const offered: Record<string, string[]> = {};
    await Promise.all(
      ids.map(async (id) => {
        try {
          const units = await qc.fetchQuery({
            queryKey: productUnitsKey(id),
            queryFn: () => fetchProductUnits(id),
            staleTime: 0,
          });
          offered[id] = units.map((u) => u.label);
        } catch {
          // ladder unreachable: that product's lines are left alone (the next save re-checks)
        }
      }),
    );
    setItems((cur) =>
      dropStaleUnitLines(cur, offeredByLadder(offered), (id) => productById.get(id)?.unitsPerBox),
    );
  };

  /**
   * Posts the sale under its Idempotency-Key (row 485). The same cart retried sends the SAME key, so the
   * server resumes the stored sale. An UNKNOWN outcome (a 5xx, a dropped connection, an error that names a
   * committed order or invoice) locks the cart behind SaleUnknownPanel; a success or a definitive refusal
   * unlocks it.
   */
  const postSale = (saleDto: CreateSaleDto) => {
    // Row 510: a resubmit after the restriction warning carries the ack, so it is a new payload (a new key).
    const body = rw.attach(saleDto) as CreateSaleDto;
    // Try again after an unknown outcome must resend exactly what was sent (the ack included), under the held key.
    lastSaleRef.current = body;
    const idempotencyKey = saleKey.keyFor(JSON.stringify(body));
    createSaleMut.mutate(
      { ...body, idempotencyKey },
      {
        // POST /orders/sell resolves to the created INVOICE (not the order) —
        // see CreatedSaleInvoice in lib/api/orders.ts.
        onSuccess: (inv) => {
          saleKey.settle({ ok: true });
          saleLockRef.current = false;
          setSaleUnknown(null);
          if (inv?.id) {
            onSaved(inv.id, inv.invoiceNumber);
            return;
          }
          // Defensive only: the sale IS already recorded server-side, so lock
          // the builder instead of leaving a live Create button behind a toast
          // that's easy to miss on a phone.
          setSaleRecorded(true);
          showToast("Sale recorded — open the invoice from the Invoices tab.");
        },
        onError: (err: any) => {
          saleKey.settle({ ok: false, error: err });
          const unknown = saleKey.unknown();
          if (unknown) {
            saleLockRef.current = true;
            setReviewOpen(false);
            setSaleUnknown(unknown);
            return;
          }
          saleLockRef.current = false;
          setSaleUnknown(null);
          if (rw.handle(err, () => postSale(saleDto))) return; // row 510
          if (unitNotOfferedCode(err)) return void onUnitNotOffered("Couldn't record the sale");
          alertInfo(
            "Couldn't record the sale",
            err?.response?.data?.message ?? err?.message ?? "Try again.",
          );
        },
      },
    );
  };

  const startNewSale = () => {
    saleKey.startNew();
    saleLockRef.current = false;
    lastSaleRef.current = null;
    setSaleUnknown(null);
  };

  /**
   * @param fromReview true only when the review sheet's own Create button fired
   *   this. The van-sale path is gated on it — see the sale branch below.
   */
  const onSave = async (fromReview = false) => {
    // D-5: name the layer block instead of the misleading "add an item" copy.
    const layerBlock = guardLayerSave(pick.saveGate(items, layerGate), false);
    if (layerBlock) {
      alertInfo("Prices aren't confirmed", layerBlock);
      return;
    }
    if (!canSave) {
      alertInfo("Add at least one item", "Tap + on any product to start the invoice.");
      return;
    }
    // The server's own money guards, surfaced before the round-trip. Both save
    // paths below are subject to them — the sale gate's own rules already keep
    // an eligible sale clear of a line discount / invoice discount, but they
    // still apply to the POST /invoices fallback.
    if (totals.hasNegativeLine) {
      alertInfo("Check line discounts", "A line's discount is larger than the line itself.");
      return;
    }
    if (totals.discount > totals.subtotal) {
      alertInfo(
        "Discount too large",
        `The invoice discount ($${totals.discount.toFixed(2)}) can't exceed the subtotal ($${totals.subtotal.toFixed(2)}).`,
      );
      return;
    }
    const issueTrim = issueDate.trim();
    if (issueTrim && !ISO_DATE.test(issueTrim)) {
      alertInfo("Bad issue date", "Use the format YYYY-MM-DD, or leave it blank for today.");
      return;
    }

    // A sale may only be recorded from the review sheet (see SaleModeField): the catalogue
    // footer's Create opens the sheet instead; it can never move stock or issue an invoice alone.
    if (saleMode.eligible && !fromReview) {
      setReviewOpen(true);
      return;
    }

    // Pending default-unit lines are settled BEFORE either request: a ladder that could not load
    // sends nothing (a blocked line must never ship as the pack by default).
    setSettling(true);
    let settled: Awaited<ReturnType<typeof settleBeforeConfirm>>;
    try {
      settled = await settleBeforeConfirm(items, resolveDefaultUnits);
    } finally {
      setSettling(false);
    }
    if (settled.kind === "blocked") {
      showToast(UNITS_BLOCKED_MESSAGE);
      if (fromReview) setReviewOpen(true); // the lines to fix are on the sheet the press just closed
      return;
    }
    // the submit-time settle stamps each resolved unit line's list price, as the background resolver does
    const lines = withUnitListPrices(
      normalizeInvoiceUnitLines(settled.lines, (id) => productById.get(id)),
      unitListPriceFor,
    );
    setItems((cur) => mergeResolvedDefaults(cur, items, lines)); // keeps edits made while this waited
    // the retry press only settles; a second press submits, from the sheet it started on
    if (settled.kind === "stop") {
      if (fromReview) setReviewOpen(true);
      return;
    }

    // Van-sale mode: collapse into ONE POST /orders/sell call. saleMode.eligible
    // already re-ran the total-equality assertion against `invoiceLines` — the
    // SAME lines `totals` above was computed from — so this can never silently
    // save for a different amount than what's on screen. Every catalog line
    // sends its EFFECTIVE unitPrice explicitly (never omitted) so the server's
    // price resolution can't diverge from the previewed price.
    if (saleMode.eligible) {
      const saleItems: CreateSaleItemInput[] = [];
      for (const [productId, line] of Object.entries(lines)) {
        const p = productById.get(productId);
        if (!p) continue;
        if (effectiveQty(line, p.unitsPerBox) <= 0) continue;
        // #2696(c) SA-558e: the server's rule A — a special price moves only with a reason.
        const item = saleItemDto(lineFor(line, p), p, {
          catalogPrice: tierPriceFor(p),
          listPrice: toNumber(p.pricePerUnit),
          isSpecial: lineSpecialFor(line, p),
        });
        if ("refused" in item) {
          alertInfo("Reason needed", reasonRequiredMessage(displayName(p)));
          return;
        }
        saleItems.push(item);
      }
      // Unlisted lines are NOT filtered out — the gate's total-equality
      // assertion already accounts for them, so they must ride along.
      for (const u of unlisted) {
        if (u.qty <= 0 || u.name.trim() === "" || u.unitPrice <= 0) continue;
        saleItems.push({ name: u.name.trim(), qty: u.qty, unitPrice: u.unitPrice });
      }
      const saleDto = {
        customerId,
        items: saleItems,
        deliveredNow,
        ...invoiceNotesField(notes, heldNotesRef.current),
        ...(shippingFee && shippingFee > 0 ? { shippingFee } : {}),
        // Only a genuinely backdated sale carries orderDate — a same-day sale
        // stays unsent so deliveredAt lands at the full current timestamp.
        ...(issueTrim && issueTrim !== todayPlusDays(0) ? { orderDate: issueTrim } : {}),
        // No dueDate: gate rule 4 (lib/sale-mode.ts) makes sale mode
        // ineligible the moment the operator touches Due date or Terms, so an
        // eligible sale's term is the seeded default (C-9), which the server's
        // own resolveDefaultTerms (customer term, else `invoice.defaultTerms`)
        // applies to the sale's invoice anyway. Sending
        // a date would put a free-text field on the wire ahead of this path's
        // ISO_DATE check.
      };
      lastSaleRef.current = saleDto;
      postSale(saleDto);
      return;
    }

    // Fallback: the existing standalone-invoice path (no order, no stock move).
    if (!ISO_DATE.test(dueDate)) {
      alertInfo("Bad due date", "Use the format YYYY-MM-DD.");
      return;
    }
    const depErr = depositErrors(depositOpen, depositPercent, depositDueDate.trim());
    if (depErr.depositDueDate || depErr.depositPercent) {
      alertInfo("Deposit incomplete", depErr.depositDueDate ?? depErr.depositPercent ?? "");
      return;
    }
    if (depositOpen && depositDueDate.trim() && !ISO_DATE.test(depositDueDate.trim())) {
      alertInfo("Bad deposit due date", "Use the format YYYY-MM-DD.");
      return;
    }
    const payload: CreateInvoiceItem[] = [];
    for (const [productId, line] of Object.entries(lines)) {
      const p = productById.get(productId);
      if (!p) continue;
      if (effectiveQty(line, p.unitsPerBox) <= 0) continue;
      // H3b: the server judges an invoice line like a sale line — a special price moves only with a reason.
      const over = invoiceItemOverride(lineFor(line, p), {
        catalogPrice: tierPriceFor(p),
        listPrice: toNumber(p.pricePerUnit),
        isSpecial: lineSpecialFor(line, p),
      });
      if ("refused" in over) {
        alertInfo("Reason needed", reasonRequiredMessage(displayName(p)));
        return;
      }
      payload.push({
        ...invoiceItemDto(
          lineFor(line, p),
          { id: productId, description: displayName(p) },
          tierPriceFor(p),
          p.unitsPerBox,
          taxRateFraction,
        ),
        ...over,
      });
    }
    // Unlisted lines → `{ description, qty, unitPrice }` (no productId).
    for (const u of unlisted) {
      if (u.qty <= 0 || u.name.trim() === "" || u.unitPrice <= 0) continue;
      payload.push(
        invoiceLineDto(
          { description: u.name.trim(), qty: u.qty, unitPrice: u.unitPrice, taxable: u.taxable },
          taxRateFraction,
        ),
      );
    }
    createMut.mutate(
      rw.attach({
        customerId,
        items: payload,
        ...plainInvoiceTermsFields(terms, dueDate),
        send,
        ...(issueTrim ? { issueDate: issueTrim } : {}),
        ...(invDiscount && invDiscount > 0 ? { discount: invDiscount } : {}),
        ...(shippingFee && shippingFee > 0 ? { shippingFee } : {}),
        ...(referenceNumber.trim() ? { referenceNumber: referenceNumber.trim() } : {}),
        ...(subject.trim() ? { subject: subject.trim() } : {}),
        ...invoiceNotesField(notes, heldNotesRef.current),
        ...depositPayload(depositOpen, depositPercent, depositDueDate.trim()),
      }),
      {
        onSuccess: (inv) => {
          onSaved(inv.id, inv.invoiceNumber);
        },
        onError: (err: any) => {
          if (rw.handle(err, () => onSave(fromReview))) return; // row 510
          const keptId = keptDraftInvoiceId(err);
          if (keptId) return void onKeptDraft(keptId, err);
          if (unitNotOfferedCode(err)) return void onUnitNotOffered("Couldn't create invoice");
          if (isInvoiceCreateKeyReused(err))
            return alertInfo("Invoice already saved", INVOICE_CREATE_KEY_REUSED_COPY); // IF-1a
          if (isInvoiceReplayTargetRemoved(err))
            return alertInfo("Couldn't create invoice", INVOICE_REPLAY_TARGET_REMOVED_COPY); // R-633d
          alertInfo(
            "Couldn't create invoice",
            safeTextErrorCopy(err) ?? err?.response?.data?.message ?? err?.message ?? "Try again.",
          );
        },
      },
    );
  };

  // The review sheet's copy of this opener is unreachable until the invoice has
  // a line, so the catalog list owns the only zero-item path to an ad-hoc item.
  const unlistedPlacement = unlistedAffordancePlacement({
    rowCount: filtered.length,
    // Suppress mid-search too: keepPreviousData means the rows on screen may
    // belong to the previous query.
    loading: productsLoading || isSearching,
  });
  const unlistedLabel = searchTerm
    ? `Add "${searchTerm}" as an unlisted item`
    : "Add an unlisted item";

  return (
    <>
      {/* One save trigger only — the footer Create. */}
      <NavBar
        inlineTitle="New invoice"
        leading={<NavBackButton label="Back" onPress={handleBack} />}
      />

      {saleUnknown ? (
        <SaleUnknownPanel
          unknown={saleUnknown}
          busy={createSaleMut.isPending}
          onTryAgain={() => {
            if (lastSaleRef.current) postSale(lastSaleRef.current);
          }}
          onOpen={() => onOpenRecovery(saleRecovery(saleUnknown))}
          onStartNew={() =>
            chooseAction(SALE_RECOVERY_COPY.confirmTitle, SALE_RECOVERY_COPY.confirmBody, [
              {
                label: SALE_RECOVERY_COPY.recentOrders,
                style: "default",
                onPress: () => onOpenRecovery({ kind: "recent" }),
              },
              { label: SALE_RECOVERY_COPY.startNew, style: "destructive", onPress: startNewSale },
              { label: SALE_RECOVERY_COPY.confirmKeep, style: "cancel" },
            ])
          }
        />
      ) : null}

      {/* Row 485: a sale with an unknown outcome locks the whole cart behind the panel above. */}
      <View
        style={[styles.lockWrap, saleUnknown ? styles.locked : null]}
        pointerEvents={saleUnknown ? "none" : "auto"}
      >
        <View style={styles.customerChipWrap}>
          <Pressable style={styles.customerChip} onPress={onChangeCustomer}>
            <Ionicons name="person-outline" size={14} color={ios.brand} />
            <Text style={styles.customerChipText} numberOfLines={1}>
              {customerName ?? "Customer"}
            </Text>
            <Text style={styles.customerChipChange}>Change</Text>
          </Pressable>
        </View>

        {/* Find: search + categories, pinned so they never scroll away. */}
        <SearchBar
          placeholder="Search items…"
          value={search}
          onChangeText={setSearch}
          onSubmitEditing={() => void handleSearchSubmit()}
          autoFocus
          trailing={
            <View style={styles.searchTrailing}>
              {isSearching ? <ActivityIndicator size="small" color={ios.gray[1]} /> : null}
              <Pressable
                onPress={() => setScanOpen(true)}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Scan items"
              >
                <Ionicons name="barcode-outline" size={20} color={ios.brand} />
              </Pressable>
            </View>
          }
        />

        {visible.showCategoryChips ? (
          <View style={styles.browseBar}>
            {categoryChips.length > 1 ? (
              <View style={{ flex: 1 }}>
                <FilterChipRow chips={categoryChips} value={category} onChange={setCategory} />
              </View>
            ) : (
              <View style={{ flex: 1 }} />
            )}
            <Pressable
              onPress={() => {
                setBrowsing(false);
                setCategory("All");
              }}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Close the catalogue"
              style={styles.browseClose}
            >
              <Ionicons name="close" size={18} color={ios.label2} />
            </Pressable>
          </View>
        ) : null}

        <FlatList
          ref={listRef}
          style={styles.catalogList}
          data={filtered}
          keyExtractor={productKey}
          renderItem={renderProduct}
          extraData={items}
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={7}
          // RN's own default is Android-only; forcing it on for iOS is a known
          // source of cells failing to render. No-op on web.
          removeClippedSubviews={Platform.OS === "android"}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          onScrollToIndexFailed={onScrollToIndexFailed}
          onEndReachedThreshold={0.5}
          onEndReached={() => {
            if (isPlaceholder || !hasNextPage || isFetchingNextPage) return;
            fetchNextPage();
          }}
          contentContainerStyle={styles.listContent}
          ItemSeparatorComponent={RowSpacer}
          ListEmptyComponent={
            visible.emptyHint ? (
              <View style={styles.center}>
                <Text style={styles.emptyText}>{visible.emptyHint}</Text>
              </View>
            ) : unlistedPlacement === "empty-state" ? (
              <View style={styles.center}>
                <Text style={styles.emptyText}>
                  No products{searchTerm ? " match your search" : " yet"}.
                </Text>
                <Pressable
                  style={styles.emptyUnlistedBtn}
                  onPress={() => openUnlistedModal(searchTerm)}
                  accessibilityRole="button"
                >
                  <Ionicons name="add-circle-outline" size={16} color={ios.brand} />
                  <Text style={styles.emptyUnlistedText} numberOfLines={2}>
                    {unlistedLabel}
                  </Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.center}>
                <ActivityIndicator color={ios.brand} />
              </View>
            )
          }
          ListFooterComponent={
            <>
              {visible.showBrowseButton ? (
                <Pressable
                  style={styles.listUnlistedBtn}
                  onPress={() => setBrowsing(true)}
                  accessibilityRole="button"
                  accessibilityLabel="Browse the full catalogue"
                >
                  <Ionicons name="grid-outline" size={16} color={ios.brand} />
                  <Text style={styles.listUnlistedText}>Browse catalogue</Text>
                </Pressable>
              ) : null}
              {unlistedPlacement === "list-footer" ? (
                <Pressable
                  style={styles.listUnlistedBtn}
                  onPress={() => openUnlistedModal(searchTerm)}
                  accessibilityRole="button"
                  accessibilityLabel={unlistedLabel}
                  hitSlop={4}
                >
                  <Ionicons name="add-circle-outline" size={16} color={ios.brand} />
                  <Text style={styles.listUnlistedText} numberOfLines={1}>
                    {unlistedLabel}
                  </Text>
                </Pressable>
              ) : null}
              {isFetchingNextPage ? (
                <View style={styles.pageSpinner}>
                  <ActivityIndicator color={ios.brand} />
                </View>
              ) : null}
            </>
          }
        />
      </View>

      <PriceLayerGateNotice
        gate={priceNotice ?? layerGate}
        onRetry={priceNotice ? pick.retry : priceLayer.refetch}
        textStyle={{ color: ios.system.orangeInk, fontSize: 12, textAlign: "center" }}
      />
      <View style={styles.footer}>
        {/* ONE entry point into review: the summary itself is the button —
            see NewOrderScreen's footer for the history. */}
        <Pressable
          style={[styles.footerSummaryBtn, totalItems === 0 && styles.footerSummaryBtnDisabled]}
          onPress={totalItems > 0 && !saleUnknown ? openReview : undefined}
          disabled={totalItems === 0 || !!saleUnknown}
          accessibilityRole="button"
          accessibilityLabel="Review invoice"
          accessibilityState={{ disabled: totalItems === 0 }}
          hitSlop={6}
        >
          <View style={styles.footerSummaryEyebrowRow}>
            <Text style={styles.footerEyebrow} numberOfLines={1}>
              {lineCountLabel(lineCount).toUpperCase()}
            </Text>
            {totalItems > 0 ? <Ionicons name="chevron-up" size={12} color={ios.brand} /> : null}
          </View>
          <Text style={styles.footerTotal} numberOfLines={1}>
            ${total.toFixed(2)}
          </Text>
        </Pressable>
        <Pressable
          style={[styles.confirmBtn, !canSave && styles.confirmBtnDisabled]}
          disabled={!canSave}
          onPress={() => void onSave()}
          accessibilityState={{ disabled: !canSave }}
        >
          <Text style={styles.confirmBtnText} numberOfLines={1}>
            {saving || anyUnitLoading ? "Saving…" : "Create"}
          </Text>
          <Ionicons name="arrow-forward" size={14} color="#fff" />
        </Pressable>
      </View>

      <InlineToast toast={toast} onDismiss={dismissInline} bottom={96} />

      {/* Scan mode: camera over the live invoice. The sheet owns the scan
          haptics and the tray scroll; this screen only mutates the lines. */}
      <ScanOrderSheet
        visible={scanOpen}
        // Freeze decoding, don't close — see the miss path in
        // handleBarcodeScanned for why the scanner must survive a no-match.
        paused={createCode != null || pickCode != null}
        rows={trayRows}
        flash={scanFlash}
        totalItems={totalItems}
        total={total}
        onScanned={handleBarcodeScanned}
        onChangeQty={onTrayChangeQty}
        onIncrement={onTrayIncrement}
        onDecrement={onTrayDecrement}
        onRemove={onTrayRemove}
        onReview={() => {
          setScanOpen(false);
          setReviewOpen(true);
        }}
        onDone={() => setScanOpen(false)}
      />

      <ReviewSheet
        open={reviewOpen}
        items={items}
        productById={productById}
        unlisted={unlisted}
        totals={totals}
        totalItems={totalItems}
        lineCount={lineCount}
        taxRateFraction={taxRateFraction}
        tierPriceFor={tierPriceFor}
        isSpecialFor={isSpecialFor}
        layerOf={layerOf}
        pricesUnconfirmed={layerGate.blocked}
        tierFor={effectiveTierFor}
        isStaff={isStaff}
        onChangeUnit={setUnitLabel}
        onChangeUnits={setUnits}
        onChangeReason={setLineReason}
        saving={saving || anyUnitLoading}
        onClose={() => setReviewOpen(false)}
        onIncrement={addOne}
        onDecrement={removeOne}
        onChangeQty={setQty}
        onChangeBoxes={setBoxes}
        onChangePieces={setPieces}
        onChangePrice={setLinePrice}
        onChangeDiscount={setLineDiscount}
        onToggleTaxable={toggleLineTaxable}
        onChangeNote={setLineNote}
        onToggleNote={toggleLineNote}
        onRemove={removeLine}
        onChangeUnlistedQty={updateUnlistedQty}
        onChangeUnlistedPrice={updateUnlistedPrice}
        onToggleUnlistedTaxable={toggleUnlistedTaxable}
        onRemoveUnlisted={removeUnlisted}
        onAddUnlisted={() => openUnlistedModal("")}
        details={{
          terms,
          onChangeTerms: onTermsChange,
          issueDate,
          onChangeIssueDate: onIssueDateChange,
          dueDate,
          onChangeDueDate: onDueDateChange,
          send,
          onToggleSend: () => setSend((s) => !s),
          referenceNumber,
          onChangeReferenceNumber: onReferenceNumberChange,
          subject,
          onChangeSubject: onSubjectChange,
          notes,
          onChangeNotes: setNotesText,
          showDeposit: !saleMode.eligible,
          depositOpen,
          onToggleDeposit: () => setDepositOpen((o) => !o),
          depositPercent,
          onChangeDepositPercent: setDepositPercent,
          depositDueDate,
          onChangeDepositDueDate: setDepositDueDate,
          invoiceDiscount: invDiscount,
          onChangeInvoiceDiscount: setInvDiscount,
          shippingFee,
          onChangeShippingFee: setShippingFee,
          total,
          deliveredNow,
          onChangeDeliveredNow: setDeliveredNow,
          saleEligible: saleMode.eligible,
          saleReasons: saleMode.eligible ? [] : saleMode.reasons,
          saleControlEnabled,
        }}
        onSave={() => {
          setReviewOpen(false);
          void onSave(true);
        }}
      />

      <UnlistedItemModal
        open={unlistedModalOpen}
        initialName={unlistedPrefill}
        onClose={() => setUnlistedModalOpen(false)}
        onAdd={(name, unitPrice, qty) => {
          addUnlisted(name, unitPrice, qty);
          setUnlistedModalOpen(false);
          showInline(`Added ${name}`);
        }}
      />

      {/* Ambiguous scan → pick without losing the camera. Same portal-order
          rule as the create sheet below. */}
      <ProductPickerSheet
        visible={pickCode != null}
        title="Which one?"
        activeOnly
        initialSearch={pickCode ?? undefined}
        onClose={() => setPickCode(null)}
        onSelect={(p: { id: string }) => {
          setPickCode(null);
          acceptScannedProduct(p as unknown as Product, "BOX", { startOnDefault: true });
        }}
      />

      {/* MUST STAY AFTER <ScanOrderSheet>: on react-native-web sibling Modals
          stack by portal-div mount order with no z-index, so rendering this
          earlier would hide it behind an open scan sheet. */}
      <InlineCreateProductSheet
        visible={createCode != null}
        initialCode={createCode ?? undefined}
        onClose={() => setCreateCode(null)}
        onCreated={handleInlineCreated}
      />
      {rw.modal}
    </>
  );
}

// ─── Review sheet ────────────────────────────────────────────────────────────

/** Invoice-level fields, owned by the composer and edited inside the sheet. */
interface InvoiceDetails {
  terms: string;
  onChangeTerms: (v: string) => void;
  /** Business date (YYYY-MM-DD); blank = today. */
  issueDate: string;
  onChangeIssueDate: (v: string) => void;
  dueDate: string;
  onChangeDueDate: (v: string) => void;
  send: boolean;
  onToggleSend: () => void;
  referenceNumber: string;
  onChangeReferenceNumber: (v: string) => void;
  subject: string;
  onChangeSubject: (v: string) => void;
  /** C-5: customer notes, sent on both the sale and the standalone create. */
  notes: string;
  onChangeNotes: (v: string) => void;
  /** #1529: the opt-in deposit schedule — hidden on the van-sale path (no deposit fields there). */
  showDeposit: boolean;
  depositOpen: boolean;
  onToggleDeposit: () => void;
  depositPercent: number | null;
  onChangeDepositPercent: (v: number | null) => void;
  depositDueDate: string;
  onChangeDepositDueDate: (v: string) => void;
  /** Invoice-level $ discount — applied AFTER tax. Null = unset. */
  invoiceDiscount: number | null;
  onChangeInvoiceDiscount: (v: number | null) => void;
  /** Flat shipping added after tax; never taxed. Null = unset. */
  shippingFee: number | null;
  onChangeShippingFee: (v: number | null) => void;
  /** The invoice grand total — only for the ineligible-sale disclosure copy. */
  total: number;
  // ── Van-sale mode (WP4) ──────────────────────────────────────────────────
  /** "Delivered today?" control state — default true, independent of eligibility. */
  deliveredNow: boolean;
  onChangeDeliveredNow: (v: boolean) => void;
  /** Whether the current cart can collapse into POST /orders/sell (saleModeGate). */
  saleEligible: boolean;
  /** Operator-facing reasons it can't, when ineligible ([] when eligible). */
  saleReasons: string[];
  /**
   * Whether the Yes/No control itself may be operated. NOT `saleEligible`:
   * gate rule 5 ("sending now without delivery") is a function of this
   * control's own value, so disabling on it would strand the operator on "No".
   * True whenever the CART could collapse at the control's clean position.
   */
  saleControlEnabled: boolean;
}

function ReviewSheet({
  open,
  items,
  productById,
  unlisted,
  totals,
  totalItems,
  lineCount,
  taxRateFraction,
  tierPriceFor,
  isSpecialFor,
  layerOf,
  pricesUnconfirmed,
  tierFor,
  isStaff,
  onChangeUnit,
  onChangeUnits,
  onChangeReason,
  saving,
  onClose,
  onIncrement,
  onDecrement,
  onChangeQty,
  onChangeBoxes,
  onChangePieces,
  onChangePrice,
  onChangeDiscount,
  onToggleTaxable,
  onChangeNote,
  onToggleNote,
  onRemove,
  onChangeUnlistedQty,
  onChangeUnlistedPrice,
  onToggleUnlistedTaxable,
  onRemoveUnlisted,
  onAddUnlisted,
  details,
  onSave,
}: {
  open: boolean;
  items: Record<string, InvoiceLineState>;
  productById: Map<string, Product>;
  unlisted: UnlistedLine[];
  totals: InvoiceTotals;
  totalItems: number;
  /** Lines with a quantity (row 440): what the header counts. */
  lineCount: number;
  /** 0 hides every taxable toggle (no tenant rate, or tax-exempt customer). */
  taxRateFraction: number;
  /** The customer's effective (tier / customer-price) catalog price per product. */
  tierPriceFor: (p: Product) => number;
  /** #2696(c): the server's "special" for this customer (tier ≠ 1). */
  isSpecialFor: (p: Product) => boolean;
  /** S19b: the customer's price layer per product (undefined flag-off / no typed price). */
  layerOf?: (productId: string) => readonly CustomerLayerUnit[] | null | undefined;
  /** S19b: the layer is not confirmed (unit options show an ellipsis). */
  pricesUnconfirmed?: boolean;
  /** units_v1: the EFFECTIVE tier per product, for the picker's ladder prices. */
  tierFor: (id: string) => number;
  isStaff: boolean;
  onChangeUnit: (id: string, option: UnitOption) => void;
  /** Total-pieces entry for a Piece line (re-split into boxes + loose). */
  onChangeUnits: (id: string, n: number) => void;
  onChangeReason: (id: string, reason: string) => void;
  saving: boolean;
  onClose: () => void;
  onIncrement: (id: string) => void;
  onDecrement: (id: string) => void;
  onChangeQty: (id: string, n: number) => void;
  onChangeBoxes: (id: string, n: number) => void;
  onChangePieces: (id: string, n: number) => void;
  onChangePrice: (id: string, value: number | null) => void;
  onChangeDiscount: (id: string, value: number | null) => void;
  onToggleTaxable: (id: string) => void;
  onChangeNote: (id: string, note: string) => void;
  onToggleNote: (id: string) => void;
  onRemove: (id: string) => void;
  onChangeUnlistedQty: (id: string, n: number) => void;
  onChangeUnlistedPrice: (id: string, value: number | null) => void;
  onToggleUnlistedTaxable: (id: string) => void;
  onRemoveUnlisted: (id: string) => void;
  onAddUnlisted: () => void;
  details: InvoiceDetails;
  onSave: () => void;
}) {
  // Insertion order = scan order (a repeat scan updates the key in place), which
  // is the order the operator added the lines in and the order they land on the
  // invoice — an alphabetical re-sort made scanned lines hard to verify.
  const rows = useMemo(() => {
    const list: { id: string; product: Product; line: InvoiceLineState }[] = [];
    for (const [id, line] of Object.entries(items)) {
      const product = productById.get(id);
      if (!product) continue;
      list.push({ id, product, line });
    }
    return list;
  }, [items, productById]);

  return (
    <Modal visible={open} animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.sheetBackdrop}>
        <View style={styles.sheet}>
          <View style={styles.sheetHeader}>
            <Pressable onPress={onClose} hitSlop={8} style={styles.sheetHeaderBtn}>
              <Ionicons name="chevron-down" size={22} color={ios.label2} />
            </Pressable>
            <Text style={styles.sheetTitle}>Review invoice</Text>
            <Text style={styles.sheetCount}>{lineCountLabel(lineCount)}</Text>
          </View>

          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 16, gap: 10 }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {rows.length === 0 && unlisted.length === 0 ? (
              <View style={[styles.center, { paddingVertical: 40 }]}>
                <Text style={styles.emptyText}>No items.</Text>
              </View>
            ) : (
              <>
                {rows.map(({ id, product, line }) => (
                  <ReviewRow
                    key={id}
                    product={product}
                    line={withLayerBase(line, product, tierFor(id), layerOf?.(id))}
                    taxRateFraction={taxRateFraction}
                    catalogPrice={tierPriceFor(product)}
                    isSpecial={lineIsSpecial(line, product, tierFor(id), layerOf?.(id))}
                    pricesUnconfirmed={pricesUnconfirmed}
                    tier={tierFor(id)}
                    isStaff={isStaff}
                    onChangeUnit={(o) => onChangeUnit(id, o)}
                    onChangeUnits={(n) => onChangeUnits(id, n)}
                    onChangeReason={(t) => onChangeReason(id, t)}
                    onIncrement={() => onIncrement(id)}
                    onDecrement={() => onDecrement(id)}
                    onChangeQty={(n) => onChangeQty(id, n)}
                    onChangeBoxes={(n) => onChangeBoxes(id, n)}
                    onChangePieces={(n) => onChangePieces(id, n)}
                    onChangePrice={(v) => onChangePrice(id, v)}
                    onChangeDiscount={(v) => onChangeDiscount(id, v)}
                    onToggleTaxable={() => onToggleTaxable(id)}
                    onChangeNote={(t) => onChangeNote(id, t)}
                    onToggleNote={() => onToggleNote(id)}
                    onRemove={() => onRemove(id)}
                  />
                ))}
                {unlisted.map((u) => (
                  <UnlistedReviewRow
                    key={u.id}
                    line={u}
                    taxRateFraction={taxRateFraction}
                    onChangeQty={(n) => onChangeUnlistedQty(u.id, n)}
                    onChangePrice={(v) => onChangeUnlistedPrice(u.id, v)}
                    onToggleTaxable={() => onToggleUnlistedTaxable(u.id)}
                    onRemove={() => onRemoveUnlisted(u.id)}
                  />
                ))}
              </>
            )}

            <Pressable style={styles.cartAddUnlisted} onPress={onAddUnlisted} hitSlop={4}>
              <Ionicons name="add-circle-outline" size={16} color={ios.brand} />
              <Text style={styles.cartAddUnlistedText}>Add unlisted item</Text>
            </Pressable>

            <InvoiceDetailsCard details={details} />
          </ScrollView>

          <View style={styles.cartFooter}>
            {/* Sticky, NOT in the ScrollView above: the sale disclosure has to
                be on screen at the moment the operator commits, and anything in
                the scrolling content sits below every line row. */}
            <SaleModeField details={details} />

            {/* Money breakdown — only the rows that apply, so the common
                no-tax/no-adjustment invoice keeps the old one-line footer. */}
            {totals.taxTotal > 0 || totals.discount > 0 || totals.shippingFee > 0 ? (
              <View style={styles.breakdown}>
                <View style={styles.breakdownRow}>
                  <Text style={styles.breakdownLabel}>Subtotal</Text>
                  <Text style={styles.breakdownValue}>${totals.subtotal.toFixed(2)}</Text>
                </View>
                {totals.taxTotal > 0 ? (
                  <View style={styles.breakdownRow}>
                    <Text style={styles.breakdownLabel}>Tax</Text>
                    <Text style={styles.breakdownValue}>${totals.taxTotal.toFixed(2)}</Text>
                  </View>
                ) : null}
                {totals.discount > 0 ? (
                  <View style={styles.breakdownRow}>
                    <Text style={styles.breakdownLabel}>Discount</Text>
                    <Text style={styles.breakdownValue}>−${totals.discount.toFixed(2)}</Text>
                  </View>
                ) : null}
                {totals.shippingFee > 0 ? (
                  <View style={styles.breakdownRow}>
                    <Text style={styles.breakdownLabel}>Shipping</Text>
                    <Text style={styles.breakdownValue}>+${totals.shippingFee.toFixed(2)}</Text>
                  </View>
                ) : null}
              </View>
            ) : null}
            <View style={styles.cartFooterRow}>
              <View>
                <Text style={styles.footerEyebrow}>INVOICE TOTAL</Text>
                <Text style={styles.footerTotal}>${totals.total.toFixed(2)}</Text>
              </View>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable style={styles.cartContinueBtn} onPress={onClose} hitSlop={6}>
                  <Text style={styles.cartContinueText}>Keep adding</Text>
                </Pressable>
                <Pressable
                  style={[
                    styles.confirmBtn,
                    (totalItems === 0 || saving) && styles.confirmBtnDisabled,
                  ]}
                  disabled={totalItems === 0 || saving}
                  onPress={onSave}
                  accessibilityState={{ disabled: totalItems === 0 || saving }}
                >
                  <Text style={styles.confirmBtnText}>
                    {saving
                      ? "Saving…"
                      : saveActionLabel(details.saleEligible, details.deliveredNow)}
                  </Text>
                  <Ionicons name="checkmark" size={14} color="#fff" />
                </Pressable>
              </View>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function ReviewRow({
  product,
  line,
  taxRateFraction,
  catalogPrice: catalogPriceProp,
  pricesUnconfirmed,
  isSpecial = false,
  tier,
  isStaff,
  onChangeUnit,
  onChangeUnits,
  onChangeReason,
  onIncrement,
  onDecrement,
  onChangeQty,
  onChangeBoxes,
  onChangePieces,
  onChangePrice,
  onChangeDiscount,
  onToggleTaxable,
  onChangeNote,
  onToggleNote,
  onRemove,
}: {
  product: Product;
  line: InvoiceLineState;
  taxRateFraction: number;
  /** Customer-resolved (tier / customer-price) catalog price; list when absent. */
  catalogPrice?: number;
  /** #2696(c) SA-558e: a New-sale line at a special (tier) price — moving it takes a reason. */
  isSpecial?: boolean;
  /** S19b: the layer is not confirmed: the unit picker shows an ellipsis and stays closed. */
  pricesUnconfirmed?: boolean;
  /** units_v1: the effective tier for this product's ladder prices. */
  tier: number;
  isStaff: boolean;
  onChangeUnit: (option: UnitOption) => void;
  onChangeUnits: (n: number) => void;
  onChangeReason?: (reason: string) => void;
  onIncrement: () => void;
  onDecrement: () => void;
  onChangeQty: (n: number) => void;
  onChangeBoxes: (n: number) => void;
  onChangePieces: (n: number) => void;
  onChangePrice: (value: number | null) => void;
  onChangeDiscount: (value: number | null) => void;
  onToggleTaxable: () => void;
  onChangeNote: (note: string) => void;
  onToggleNote: () => void;
  onRemove: () => void;
}) {
  const upb = Number(product.unitsPerBox ?? 0);
  // A unit-sold (ladder level) line is a plain count, never boxed UI.
  const isBoxed = upb > 1 && !line.unitLabel;
  const soldByPiece = isBoxed && line.sellBy === "unit";
  // #2698 (SA-564): one unit sold — loose units are opt-in, the same rule as CartRow.
  const [looseUnitsOpen, setLooseUnitsOpen] = useState(false);
  const showLoose = looseUnitsVisible(looseUnitsOpen, line.pieces);
  const catalogPrice = catalogPriceProp ?? toNumber(product.pricePerUnit);
  const priceBase = unitPriceBase(line, catalogPrice);
  const isOverridden = line.unitPrice != null && line.unitPrice !== priceBase;
  // #2696(c): off the special price by more than half a cent (pricing's own band).
  const movedOffSpecial =
    decideTrayPrice({
      typed: line.unitPrice ?? null,
      base: priceBase,
      listPrice: line.unitListPrice ?? toNumber(product.pricePerUnit),
      isSpecial,
      reason: "x",
    }).kind === "set";
  const qty = effectiveQty(line, product.unitsPerBox);
  // Post-discount, matching the server's stored line subtotal (tax rides in the
  // sheet footer, never on the row).
  const t = invoiceTotalsLine(line, product.unitsPerBox, catalogPrice, 0);
  const lineTotal = Math.max(
    0,
    computeLineSubtotal({
      unitPrice: t.unitPrice,
      qty: t.qty,
      boxes: t.boxes,
      pieces: t.pieces,
      unitsPerBox: t.unitsPerBox,
    }) - (line.discount ?? 0),
  );

  return (
    <View style={styles.cartRow}>
      <View style={styles.cartRowHeader}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.cartRowName} numberOfLines={2}>
            {displayName(product)}
          </Text>
          <Text style={styles.cartRowMeta} numberOfLines={1}>
            {line.unitLabel
              ? `${line.unitLabel} of ${line.unitFactor}`
              : isBoxed
                ? `case of ${upb}`
                : product.unit
                  ? `per ${product.unit}`
                  : ""}
            {product.sku
              ? `${line.unitLabel || isBoxed || product.unit ? " · " : ""}${product.sku}`
              : ""}
          </Text>
        </View>
        <Pressable onPress={onRemove} hitSlop={8} style={styles.cartRowRemove}>
          <Ionicons name="trash-outline" size={18} color={ios.system.redInk} />
        </Pressable>
      </View>

      {/* Editable price — the "discounted price". Defaults to the catalog price;
          typing another value records a one-time override for this line. */}
      <View style={styles.cartPriceRow}>
        <Text style={styles.cartPriceLabel}>
          {line.unitLabel ? `Price / ${line.unitLabel}` : `Price${isBoxed ? " / case" : ""}`}
        </Text>
        <View style={styles.cartPriceInputWrap}>
          <Text style={styles.cartPriceCurrency}>$</Text>
          <MoneyTextInput
            style={[styles.cartPriceInput, isOverridden && styles.cartPriceInputActive]}
            value={line.unitPrice ?? null}
            onChangeValue={onChangePrice}
            placeholder={priceBase.toFixed(2)}
            returnKeyType="done"
          />
          {isOverridden ? (
            <Text style={styles.cartPriceWas} numberOfLines={1}>
              ${priceBase.toFixed(2)}
            </Text>
          ) : null}
        </View>
      </View>
      {isSpecial && onChangeReason && movedOffSpecial ? (
        <TextInput
          style={styles.cartPriceInput}
          value={line.overrideReason ?? ""}
          onChangeText={onChangeReason}
          maxLength={200}
          placeholder="Reason (required)"
          placeholderTextColor={ios.label3}
          accessibilityLabel="Reason (required)"
        />
      ) : null}

      {isStaff ? (
        <UnitPickerRow
          line={pickerLineOf(product.id, line, catalogPrice)}
          product={product}
          tier={tier}
          pricesUnconfirmed={pricesUnconfirmed}
          onChange={onChangeUnit}
          style={{ marginBottom: 8 }}
        />
      ) : null}

      {soldByPiece ? (
        <StepperRow
          label="Total pieces"
          value={qty}
          onChange={onChangeUnits}
          hint={`${upb} pcs per box`}
        />
      ) : isBoxed ? (
        <>
          <StepperRow label="Cases" value={line.boxes ?? 0} onChange={onChangeBoxes} />
          {showLoose ? (
            <View style={styles.looseRow}>
              <View style={{ flex: 1 }}>
                <StepperRow
                  label="Extra loose units"
                  value={line.pieces ?? 0}
                  onChange={onChangePieces}
                  max={upb - 1}
                  hint={`${product.unit ?? "units"} · ${upb} per case`}
                />
              </View>
              {canRemoveLooseUnits(line.boxes) ? (
                <Pressable
                  onPress={() => {
                    onChangePieces(0);
                    setLooseUnitsOpen(false);
                  }}
                  hitSlop={8}
                  style={styles.looseRemove}
                  accessibilityRole="button"
                  accessibilityLabel="Remove extra units"
                >
                  <Ionicons name="close" size={16} color={ios.label2} />
                </Pressable>
              ) : null}
            </View>
          ) : (
            <Pressable
              onPress={() => setLooseUnitsOpen(true)}
              hitSlop={8}
              style={styles.looseAdd}
              accessibilityRole="button"
              accessibilityLabel="Add extra loose units"
            >
              <Text style={styles.looseAddText}>+ units</Text>
            </Pressable>
          )}
        </>
      ) : (
        <StepperRow
          label={
            line.unitLabel
              ? `Qty (${line.unitLabel})`
              : `Qty${product.unit ? ` (${product.unit})` : ""}`
          }
          value={line.qty ?? 0}
          onChange={onChangeQty}
          onIncrement={onIncrement}
          onDecrement={onDecrement}
        />
      )}

      {/* Line discount — flat $ off, comes off BEFORE tax (server rule). */}
      <View style={styles.cartPriceRow}>
        <Text style={styles.cartPriceLabel}>Discount</Text>
        <View style={styles.cartPriceInputWrap}>
          <Text style={styles.cartPriceCurrency}>−$</Text>
          <MoneyTextInput
            style={[styles.cartPriceInput, (line.discount ?? 0) > 0 && styles.cartPriceInputActive]}
            value={line.discount ?? null}
            onChangeValue={onChangeDiscount}
            placeholder="0.00"
            returnKeyType="done"
          />
        </View>
      </View>

      {/* Taxable — hidden when there's no tenant rate or the customer is exempt. */}
      {taxRateFraction > 0 ? (
        <TaxableRow
          taxable={!!line.taxable}
          rateFraction={taxRateFraction}
          onToggle={onToggleTaxable}
        />
      ) : null}

      {/* Per-line note — prints under the description on the invoice PDF. */}
      {line.noteOpen || line.note?.trim() ? (
        <TextInput
          value={line.note ?? ""}
          onChangeText={onChangeNote}
          placeholder="Note for this item (prints on invoice)"
          placeholderTextColor={ios.label3}
          maxLength={500}
          returnKeyType="done"
          style={styles.cartNoteInput}
        />
      ) : (
        <Pressable onPress={onToggleNote} hitSlop={6} style={styles.cartNoteAdd}>
          <Ionicons name="create-outline" size={14} color={ios.brand} />
          <Text style={styles.cartNoteAddText}>Add note</Text>
        </Pressable>
      )}

      <View style={styles.cartRowFooter}>
        <Text style={styles.cartRowFooterLabel}>Line total</Text>
        <Text style={styles.cartRowFooterValue}>${lineTotal.toFixed(2)}</Text>
      </View>
    </View>
  );
}

/** "Taxable (8.25%)" checkbox row shared by catalog + unlisted review rows. */
function TaxableRow({
  taxable,
  rateFraction,
  onToggle,
}: {
  taxable: boolean;
  rateFraction: number;
  onToggle: () => void;
}) {
  return (
    <Pressable style={styles.sendRow} onPress={onToggle} hitSlop={4} accessibilityRole="checkbox">
      <View style={[styles.checkbox, taxable && styles.checkboxOn]}>
        {taxable ? <Text style={styles.checkboxTick}>✓</Text> : null}
      </View>
      <Text style={styles.sendLabel}>
        Taxable ({(rateFraction * 100).toFixed(2).replace(/\.?0+$/, "")}%)
      </Text>
    </Pressable>
  );
}

/** Review row for an ad-hoc (unlisted) line: editable price + qty, "Custom" tag.
 *  Taxable is the only money exception here — the price is already free-entry,
 *  so a separate discount field would just be a second way to type the price. */
function UnlistedReviewRow({
  line,
  taxRateFraction,
  onChangeQty,
  onChangePrice,
  onToggleTaxable,
  onRemove,
}: {
  line: UnlistedLine;
  taxRateFraction: number;
  onChangeQty: (n: number) => void;
  onChangePrice: (value: number | null) => void;
  onToggleTaxable: () => void;
  onRemove: () => void;
}) {
  const lineTotal = computeLineSubtotal({ unitPrice: line.unitPrice, qty: line.qty });
  return (
    <View style={styles.cartRow}>
      <View style={styles.cartRowHeader}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={styles.unlistedTagRow}>
            <Text style={styles.cartRowName} numberOfLines={2}>
              {line.name || "Unlisted item"}
            </Text>
            <View style={styles.customTag}>
              <Text style={styles.customTagText}>Custom</Text>
            </View>
          </View>
        </View>
        <Pressable onPress={onRemove} hitSlop={8} style={styles.cartRowRemove}>
          <Ionicons name="trash-outline" size={18} color={ios.system.redInk} />
        </Pressable>
      </View>

      <View style={styles.cartPriceRow}>
        <Text style={styles.cartPriceLabel}>Price</Text>
        <View style={styles.cartPriceInputWrap}>
          <Text style={styles.cartPriceCurrency}>$</Text>
          <MoneyTextInput
            style={[styles.cartPriceInput, styles.cartPriceInputActive]}
            value={line.unitPrice || null}
            onChangeValue={onChangePrice}
            placeholder="0.00"
            returnKeyType="done"
          />
        </View>
      </View>

      <StepperRow
        label="Qty"
        value={line.qty}
        onChange={onChangeQty}
        onIncrement={() => onChangeQty(line.qty + 1)}
        onDecrement={() => onChangeQty(Math.max(0, line.qty - 1))}
      />

      {taxRateFraction > 0 ? (
        <TaxableRow
          taxable={!!line.taxable}
          rateFraction={taxRateFraction}
          onToggle={onToggleTaxable}
        />
      ) : null}

      <View style={styles.cartRowFooter}>
        <Text style={styles.cartRowFooterLabel}>Line total</Text>
        <Text style={styles.cartRowFooterValue}>${lineTotal.toFixed(2)}</Text>
      </View>
    </View>
  );
}

/** Labelled row wrapping the shared stepper. */
function StepperRow({
  label,
  value,
  onChange,
  onIncrement,
  onDecrement,
  max,
  hint,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  onIncrement?: () => void;
  onDecrement?: () => void;
  max?: number;
  hint?: string;
}) {
  return (
    <View style={styles.stepperRow}>
      <View style={{ flex: 1 }}>
        <Text style={styles.stepperLabel} numberOfLines={1}>
          {label}
        </Text>
        {hint ? (
          <Text style={styles.stepperHint} numberOfLines={1}>
            {hint}
          </Text>
        ) : null}
      </View>
      <QtyStepper
        value={value}
        onChangeQty={onChange}
        onIncrement={onIncrement}
        onDecrement={onDecrement}
        max={max}
      />
    </View>
  );
}

/**
 * What the button about to be tapped will actually do. A van sale creates an
 * order, deducts stock and (delivered-today) issues AND sends the invoice, so
 * the label may never keep saying "Create invoice" on that path.
 */
function saveActionLabel(saleEligible: boolean, deliveredNow: boolean): string {
  if (!saleEligible) return "Create invoice";
  return deliveredNow ? "Record sale" : "Create order";
}

/**
 * Van-sale mode (WP4/PR-4): collapses create→confirm→deliver→invoice→send into
 * ONE POST /orders/sell call when saleModeGate says the previewed total can't
 * silently change at save. Locked (both items disabled) when the CART can't
 * collapse at all; the reason is always shown.
 *
 * This lives in the review sheet's STICKY footer, next to the Create button —
 * never inside the scrolling content, which sits below every line row and so
 * could let an operator record a sale without the disclosure ever rendering.
 */
function SaleModeField({ details: d }: { details: InvoiceDetails }) {
  const disclosure = !d.saleEligible
    ? `Saving as a regular invoice (no delivery tracking) — ${d.saleReasons.join(", ")}. Your total stays $${d.total.toFixed(2)} exactly as shown.`
    : d.deliveredNow
      ? "Records the sale now: the order is marked delivered, stock is deducted, and the invoice is issued and sent. Available customer credit is applied automatically."
      : "Creates a pending order with a draft invoice. Stock is deducted now; the invoice unlocks for sending once the order is delivered.";

  return (
    <View style={styles.saleModeField}>
      <Text style={styles.detailLabel}>Delivered today?</Text>
      <SegmentedControl
        items={["Yes", "No"]}
        value={d.deliveredNow ? "Yes" : "No"}
        onChange={(v) => d.onChangeDeliveredNow(v === "Yes")}
        disabledItems={d.saleControlEnabled ? [] : ["Yes", "No"]}
      />
      <Text style={styles.detailHelp}>{disclosure}</Text>
    </View>
  );
}

/** Terms, dates and delivery — everything that isn't a line, in one card. */
function InvoiceDetailsCard({ details: d }: { details: InvoiceDetails }) {
  // Sending is implied (not optional) only once the sale path is actually
  // going to run — eligible AND the operator asked for delivered-today. An
  // ineligible cart, or a NO (deliver-later) sale, still needs an explicit
  // Send choice.
  const showSendToggle = !(d.saleEligible && d.deliveredNow);

  return (
    <View style={styles.detailsCard}>
      <Text style={styles.detailsTitle}>Invoice details</Text>

      <View style={styles.detailField}>
        <Text style={styles.detailLabel}>Payment terms</Text>
        <FilterChipRow
          chips={TERM_CHIPS}
          value={d.terms}
          onChange={d.onChangeTerms}
          paddingHorizontal={0}
        />
      </View>

      <View style={styles.detailField}>
        <Text style={styles.detailLabel}>Issue date (backdate)</Text>
        <TextInput
          value={d.issueDate}
          onChangeText={d.onChangeIssueDate}
          placeholder="YYYY-MM-DD"
          placeholderTextColor={ios.label3}
          keyboardType="numbers-and-punctuation"
          style={styles.detailInput}
        />
        <Text style={styles.detailHelp}>
          The day the invoice was actually issued. Leave blank for today.
        </Text>
      </View>

      <View style={styles.detailField}>
        <Text style={styles.detailLabel}>Due date</Text>
        <TextInput
          value={d.dueDate}
          onChangeText={d.onChangeDueDate}
          placeholder="YYYY-MM-DD"
          placeholderTextColor={ios.label3}
          keyboardType="numbers-and-punctuation"
          style={styles.detailInput}
        />
      </View>

      {/* #1529 (SA-517 PR-B): web's deposit schedule — a percent of the total due by its own date.
          The dollar amount is derived server-side, never stored. Standalone invoices only. */}
      {d.showDeposit &&
        (d.depositOpen ? (
          <View style={styles.detailField} testID="deposit-fields">
            <View style={styles.detailMoneyRow}>
              <View style={styles.detailMoneyCol}>
                <Text style={styles.detailLabel}>Deposit %</Text>
                <TextInput
                  testID="deposit-percent"
                  value={d.depositPercent == null ? "" : String(d.depositPercent)}
                  onChangeText={(t) => {
                    const v = t.replace(/[^0-9.]/g, "");
                    d.onChangeDepositPercent(
                      v === "" || Number.isNaN(Number(v)) ? null : Number(v),
                    );
                  }}
                  placeholder="e.g. 50"
                  placeholderTextColor={ios.label3}
                  keyboardType="decimal-pad"
                  style={styles.detailInput}
                />
              </View>
              <View style={styles.detailMoneyCol}>
                <Text style={styles.detailLabel}>Deposit due date</Text>
                <TextInput
                  testID="deposit-due-date"
                  value={d.depositDueDate}
                  onChangeText={d.onChangeDepositDueDate}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={ios.label3}
                  keyboardType="numbers-and-punctuation"
                  style={styles.detailInput}
                />
              </View>
            </View>
            <Text style={styles.detailHelp}>
              The deposit amount is this percent of the invoice total, due by its own date.
            </Text>
            <Pressable onPress={d.onToggleDeposit} accessibilityRole="button" hitSlop={8}>
              <Text style={styles.depositLink}>Remove deposit</Text>
            </Pressable>
          </View>
        ) : (
          <Pressable
            onPress={d.onToggleDeposit}
            accessibilityRole="button"
            hitSlop={8}
            testID="add-deposit"
          >
            <Text style={styles.depositLink}>+ Add deposit</Text>
          </Pressable>
        ))}

      <View style={styles.detailField}>
        <Text style={styles.detailLabel}>Reference number</Text>
        <TextInput
          value={d.referenceNumber}
          onChangeText={d.onChangeReferenceNumber}
          placeholder="PO / reference (optional)"
          placeholderTextColor={ios.label3}
          style={styles.detailInput}
        />
      </View>

      <View style={styles.detailField}>
        <Text style={styles.detailLabel}>Subject</Text>
        <TextInput
          value={d.subject}
          onChangeText={d.onChangeSubject}
          placeholder="Shown on the invoice header (optional)"
          placeholderTextColor={ios.label3}
          style={styles.detailInput}
        />
      </View>

      <View style={styles.detailField}>
        <Text style={styles.detailLabel}>Customer notes</Text>
        <TextInput
          value={d.notes}
          onChangeText={d.onChangeNotes}
          placeholder="Visible to the customer (optional)"
          placeholderTextColor={ios.label3}
          multiline
          style={[styles.detailInput, styles.detailNotes]}
          testID="invoice-notes"
        />
      </View>

      {/* Whole-invoice adjustments. Discount comes off AFTER tax; shipping is
          never taxed — the review footer shows both applied. */}
      <View style={styles.detailMoneyRow}>
        <View style={styles.detailMoneyCol}>
          <Text style={styles.detailLabel}>Invoice discount ($)</Text>
          <MoneyTextInput
            value={d.invoiceDiscount}
            onChangeValue={d.onChangeInvoiceDiscount}
            placeholder="0.00"
            placeholderTextColor={ios.label3}
            style={styles.detailInput}
            returnKeyType="done"
          />
        </View>
        <View style={styles.detailMoneyCol}>
          <Text style={styles.detailLabel}>Shipping fee ($)</Text>
          <MoneyTextInput
            value={d.shippingFee}
            onChangeValue={d.onChangeShippingFee}
            placeholder="0.00"
            placeholderTextColor={ios.label3}
            style={styles.detailInput}
            returnKeyType="done"
          />
        </View>
      </View>

      {showSendToggle ? (
        <Pressable style={styles.sendRow} onPress={d.onToggleSend}>
          <View style={[styles.checkbox, d.send && styles.checkboxOn]}>
            {d.send ? <Text style={styles.checkboxTick}>✓</Text> : null}
          </View>
          <Text style={styles.sendLabel}>Send immediately on create</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

// ─── Unlisted item modal ─────────────────────────────────────────────────────

function UnlistedItemModal({
  open,
  initialName,
  onClose,
  onAdd,
}: {
  open: boolean;
  /** Prefills the description — the search term that matched no catalog product. */
  initialName?: string;
  onClose: () => void;
  onAdd: (name: string, unitPrice: number, qty: number) => void;
}) {
  const [name, setName] = useState("");
  const [priceText, setPriceText] = useState("");
  const [qtyText, setQtyText] = useState("1");

  useEffect(() => {
    if (open) {
      setName(initialName ?? "");
      setPriceText("");
      setQtyText("1");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const price = parseFloat(priceText);
  const qty = parseInt(qtyText || "0", 10);
  const valid = name.trim() !== "" && Number.isFinite(price) && price > 0 && qty > 0;

  return (
    <Modal visible={open} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.unlistedOverlay} onPress={onClose}>
        <Pressable style={styles.unlistedCard} onPress={(e) => e.stopPropagation()}>
          <Text style={styles.unlistedTitle}>Add unlisted item</Text>
          <Text style={styles.unlistedSub}>A one-off line that isn't in your catalog.</Text>

          <Text style={styles.unlistedFieldLabel}>Item description</Text>
          <TextInput
            style={styles.unlistedInput}
            value={name}
            onChangeText={setName}
            placeholder="e.g. Delivery surcharge"
            placeholderTextColor={ios.label3}
            autoFocus
            returnKeyType="next"
          />

          <View style={{ flexDirection: "row", gap: 10 }}>
            <View style={{ flex: 1 }}>
              <Text style={styles.unlistedFieldLabel}>Unit price</Text>
              <TextInput
                style={styles.unlistedInput}
                value={priceText}
                onChangeText={setPriceText}
                placeholder="0.00"
                placeholderTextColor={ios.label3}
                keyboardType="decimal-pad"
                selectTextOnFocus
              />
            </View>
            <View style={{ width: 96 }}>
              <Text style={styles.unlistedFieldLabel}>Qty</Text>
              <TextInput
                style={styles.unlistedInput}
                value={qtyText}
                onChangeText={(t) => setQtyText(sanitizeIntInput(t))}
                placeholder="1"
                placeholderTextColor={ios.label3}
                keyboardType="number-pad"
                maxLength={5}
                selectTextOnFocus
              />
            </View>
          </View>

          <View style={styles.modalBtns}>
            <Pressable style={styles.modalBtnGhost} onPress={onClose}>
              <Text style={styles.modalBtnGhostText}>Cancel</Text>
            </Pressable>
            <Pressable
              style={[styles.modalBtnFill, !valid && styles.modalBtnDisabled]}
              onPress={() => valid && onAdd(name.trim(), price, qty)}
              disabled={!valid}
            >
              <Text style={styles.modalBtnFillText}>Add to invoice</Text>
            </Pressable>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  // #2698: the opt-in loose-units control (dashed, small) and its remove button — as CartRow.
  looseRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  looseRemove: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: ios.fill,
  },
  looseAdd: {
    alignSelf: "flex-start",
    marginTop: 2,
    marginBottom: 6,
    paddingHorizontal: 12,
    minHeight: 32,
    justifyContent: "center",
    borderRadius: 8,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: ios.separator,
  },
  looseAddText: { fontSize: 13, fontFamily: "Inter_600SemiBold", color: ios.brand },
  safe: { flex: 1, backgroundColor: ios.bgElev },
  center: { padding: 40, alignItems: "center" },
  emptyText: { fontSize: 14, fontFamily: "Inter_400Regular", color: ios.label2 },

  customerList: {
    marginHorizontal: 16,
    backgroundColor: ios.bgElev,
    borderRadius: 12,
    overflow: "hidden",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: ios.separator,
  },
  customerRow: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  avatar: {
    width: 36,
    height: 36,
    borderRadius: 999,
    backgroundColor: ios.brandWash,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { color: ios.brand, fontSize: 13, fontFamily: "Inter_700Bold" },
  customerName: { fontSize: 15, fontFamily: "Inter_600SemiBold", color: ios.label },
  customerSub: {
    fontSize: 12,
    fontFamily: "Inter_400Regular",
    color: ios.label2,
    marginTop: 1,
  },

  customerChipWrap: { paddingHorizontal: 16, paddingTop: 10 },
  customerChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: ios.brandWash,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
  customerChipText: {
    fontSize: 14,
    fontFamily: "Inter_600SemiBold",
    color: ios.brand,
    flexShrink: 1,
  },
  customerChipChange: {
    fontSize: 12,
    fontFamily: "Inter_500Medium",
    color: ios.brand,
    opacity: 0.65,
    marginLeft: 6,
  },

  browseBar: { flexDirection: "row", alignItems: "center", gap: 4, paddingRight: 12 },
  browseClose: { padding: 6 },
  lockWrap: { flex: 1 },
  locked: { opacity: 0.45 },
  catalogList: { flex: 1 },
  listContent: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 16, flexGrow: 1 },
  pageSpinner: { paddingVertical: 16, alignItems: "center" },
  searchTrailing: { flexDirection: "row", alignItems: "center", gap: 10 },
  rowSpacer: { height: 10 },
  emptyUnlistedBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 14,
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 12,
    backgroundColor: ios.brandWash,
  },
  emptyUnlistedText: {
    flexShrink: 1,
    color: ios.brand,
    fontSize: 14,
    fontFamily: "Inter_600SemiBold",
  },
  // Tail of the catalog: the same escape hatch, quiet enough not to read as a
  // second primary action next to the rows' Add buttons.
  listUnlistedBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    minHeight: 44,
    marginTop: 12,
    paddingHorizontal: 14,
  },
  listUnlistedText: {
    flexShrink: 1,
    color: ios.brand,
    fontSize: 14,
    fontFamily: "Inter_400Regular",
  },

  footer: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 16,
    backgroundColor: ios.bgElev,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: ios.separator,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  footerSummaryBtn: {
    backgroundColor: ios.brandWash,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  footerSummaryBtnDisabled: { backgroundColor: "transparent", paddingHorizontal: 0 },
  footerSummaryEyebrowRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  footerEyebrow: {
    fontSize: 11,
    fontFamily: "Inter_700Bold",
    color: ios.label2,
    letterSpacing: 0.4,
  },
  footerTotal: {
    fontSize: 24,
    fontFamily: "Inter_700Bold",
    color: ios.label,
    fontVariant: ["tabular-nums"],
  },
  confirmBtn: {
    backgroundColor: ios.brand,
    borderRadius: 14,
    paddingHorizontal: 18,
    paddingVertical: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  confirmBtnDisabled: { opacity: 0.4 },
  confirmBtnText: { color: "#fff", fontSize: 14, fontFamily: "Inter_600SemiBold" },

  // ── Review sheet ──────────────────────────────────────────────────────────
  sheetBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.45)",
    justifyContent: "flex-end",
  },
  sheet: {
    backgroundColor: ios.bg,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    maxHeight: "92%",
    minHeight: "55%",
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: ios.separator,
  },
  sheetHeaderBtn: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  sheetTitle: {
    flex: 1,
    textAlign: "center",
    fontSize: 16,
    fontFamily: "Inter_700Bold",
    color: ios.label,
  },
  sheetCount: {
    width: 64,
    textAlign: "right",
    fontSize: 12,
    fontFamily: "Inter_500Medium",
    color: ios.label2,
    marginRight: 6,
  },
  cartRow: {
    backgroundColor: ios.bgElev,
    borderRadius: 14,
    padding: 12,
    gap: 10,
  },
  cartRowHeader: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
  cartRowName: {
    fontSize: 15,
    fontFamily: "Inter_600SemiBold",
    color: ios.label,
    letterSpacing: -0.2,
  },
  cartRowMeta: {
    fontSize: 12,
    fontFamily: "Inter_400Regular",
    color: ios.label2,
    marginTop: 2,
    fontVariant: ["tabular-nums"],
  },
  cartRowRemove: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: ios.fill3,
    alignItems: "center",
    justifyContent: "center",
  },
  cartPriceRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  cartPriceLabel: { fontSize: 14, fontFamily: "Inter_500Medium", color: ios.label },
  cartPriceInputWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  cartPriceCurrency: { fontSize: 14, fontFamily: "Inter_400Regular", color: ios.label2 },
  cartPriceInput: {
    minWidth: 70,
    // Caps the react-native-web intrinsic width; never binds on native.
    maxWidth: MONEY_INPUT_MAX_WIDTH,
    flexShrink: 0,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: ios.separator,
    borderRadius: 8,
    textAlign: "right",
    fontSize: 15,
    fontFamily: "Inter_600SemiBold",
    color: ios.label,
    fontVariant: ["tabular-nums"],
  },
  cartPriceInputActive: { borderColor: ios.brand, color: ios.brand },
  cartPriceWas: {
    fontSize: 11,
    fontFamily: "Inter_400Regular",
    color: ios.label2,
    textDecorationLine: "line-through",
  },
  stepperRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  stepperLabel: { fontSize: 14, fontFamily: "Inter_500Medium", color: ios.label },
  stepperHint: {
    fontSize: 11,
    fontFamily: "Inter_400Regular",
    color: ios.label3,
    marginTop: 1,
  },
  cartRowFooter: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: ios.separator,
  },
  cartRowFooterLabel: { fontSize: 12, fontFamily: "Inter_500Medium", color: ios.label2 },
  cartRowFooterValue: {
    fontSize: 15,
    fontFamily: "Inter_700Bold",
    color: ios.label,
    fontVariant: ["tabular-nums"],
  },
  // Per-line note affordance — same recipe as NewOrderScreen's cart rows.
  cartNoteAdd: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 4,
  },
  cartNoteAddText: { fontSize: 12, fontFamily: "Inter_500Medium", color: ios.brand },
  cartNoteInput: {
    backgroundColor: ios.fill3,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
    fontFamily: "Inter_400Regular",
    color: ios.label,
  },
  // Review-footer money breakdown (only rendered when tax/discount/shipping apply).
  breakdown: {
    gap: 3,
    paddingBottom: 8,
    marginBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: ios.separator,
  },
  breakdownRow: { flexDirection: "row", justifyContent: "space-between" },
  breakdownLabel: { fontSize: 12, fontFamily: "Inter_400Regular", color: ios.label2 },
  breakdownValue: {
    fontSize: 12,
    fontFamily: "Inter_500Medium",
    color: ios.label,
    fontVariant: ["tabular-nums"],
  },
  cartAddUnlisted: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: ios.brandWash,
    borderRadius: 12,
    paddingVertical: 12,
    marginTop: 4,
  },
  cartAddUnlistedText: { color: ios.brand, fontSize: 14, fontFamily: "Inter_600SemiBold" },
  cartFooter: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 20,
    backgroundColor: ios.bgElev,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: ios.separator,
  },
  cartFooterRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  cartContinueBtn: {
    paddingHorizontal: 14,
    paddingVertical: 14,
    borderRadius: 14,
    backgroundColor: ios.fill3,
  },
  cartContinueText: { color: ios.label, fontSize: 14, fontFamily: "Inter_600SemiBold" },

  // ── Invoice details card ──────────────────────────────────────────────────
  detailsCard: {
    backgroundColor: ios.bgElev,
    borderRadius: 14,
    padding: 12,
    gap: 12,
    marginTop: 4,
  },
  detailsTitle: { fontSize: 14, fontFamily: "Inter_600SemiBold", color: ios.label },
  detailField: { gap: 6 },
  // Same field styling, but it sits in the sheet's sticky footer above the
  // money breakdown — hence its own rule off.
  saleModeField: {
    gap: 6,
    paddingBottom: 10,
    marginBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: ios.separator,
  },
  detailLabel: { fontSize: 13, fontFamily: "Inter_500Medium", color: ios.label },
  detailInput: {
    backgroundColor: ios.fill3,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    fontFamily: "Inter_400Regular",
    color: ios.label,
  },
  detailNotes: { minHeight: 72, textAlignVertical: "top" },
  detailHelp: { fontSize: 11, fontFamily: "Inter_400Regular", color: ios.label3 },
  depositLink: { fontSize: 13, fontFamily: "Inter_500Medium", color: ios.brand },
  detailMoneyRow: { flexDirection: "row", gap: 10 },
  // flex-basis split, not flex:1 — RNW TextInputs carry an intrinsic width that
  // otherwise pushes the second column off a 320px sheet (see lib/row-layout.ts).
  detailMoneyCol: { flexBasis: 0, flexGrow: 1, minWidth: 0, gap: 6 },
  sendRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: ios.separator,
    alignItems: "center",
    justifyContent: "center",
  },
  checkboxOn: { backgroundColor: ios.brand, borderColor: ios.brand },
  checkboxTick: { color: "#fff", fontFamily: "Inter_700Bold" },
  sendLabel: { fontSize: 13, fontFamily: "Inter_500Medium", color: ios.label },

  // ── Unlisted tag + modal ──────────────────────────────────────────────────
  unlistedTagRow: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  customTag: {
    backgroundColor: ios.system.orangeWash,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  customTagText: {
    fontSize: 11,
    fontFamily: "Inter_600SemiBold",
    color: ios.system.orangeInk,
    letterSpacing: 0.2,
  },
  unlistedOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.45)",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  unlistedCard: {
    backgroundColor: ios.bgElev,
    borderRadius: 20,
    padding: 20,
    width: "100%",
    maxWidth: 380,
  },
  unlistedTitle: {
    fontSize: 17,
    fontFamily: "Inter_700Bold",
    color: ios.label,
    letterSpacing: -0.3,
    marginBottom: 2,
  },
  unlistedSub: {
    fontSize: 13,
    fontFamily: "Inter_400Regular",
    color: ios.label2,
    marginBottom: 12,
  },
  unlistedFieldLabel: {
    fontSize: 12,
    fontFamily: "Inter_600SemiBold",
    color: ios.label2,
    letterSpacing: 0.3,
    marginBottom: 6,
  },
  unlistedInput: {
    backgroundColor: ios.fill3,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
    fontFamily: "Inter_500Medium",
    color: ios.label,
    marginBottom: 12,
  },
  modalBtns: { flexDirection: "row", gap: 10, marginTop: 4 },
  modalBtnGhost: {
    flex: 1,
    paddingVertical: 13,
    borderRadius: 12,
    alignItems: "center",
    backgroundColor: ios.fill3,
  },
  modalBtnGhostText: { fontSize: 15, fontFamily: "Inter_600SemiBold", color: ios.label },
  modalBtnFill: {
    flex: 1,
    paddingVertical: 13,
    borderRadius: 12,
    alignItems: "center",
    backgroundColor: ios.brand,
  },
  modalBtnDisabled: { opacity: 0.4 },
  modalBtnFillText: { fontSize: 15, fontFamily: "Inter_600SemiBold", color: "#fff" },
});
