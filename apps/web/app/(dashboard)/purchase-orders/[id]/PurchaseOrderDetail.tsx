"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Download, FileText, PackageCheck, Pencil, Send, X } from "lucide-react";
import { Button, EmptyState, PageHeader, Skeleton, useToast } from "@routeflow/ui/web";
import { poDisplayTotal } from "@routeflow/pricing";
import { costHidden, PO_SEND_WORDS, poSendTo } from "@routeflow/types";
import { formatMoney } from "@/lib/format";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { fmtCalendarDate, fmtDate } from "@/lib/formatting";
import { usePageTitle } from "@/lib/page-title-context";
import { usePlanFlag } from "@/lib/api/plan-flags";
import { planFlagVisible } from "@/lib/plan-gated-nav";
import { useProducts, useProductsByIds } from "@/lib/api/products";
import { displayProductName } from "@/lib/product-display";
import { sellableOnly } from "@/lib/product-search-groups";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Cost, CostEye } from "@/components/cost/CostDisplay";
import { HiddenCost } from "@/components/HiddenCost";
import {
  useCancelPurchaseOrder,
  useClosePurchaseOrder,
  usePurchaseOrder,
  usePurchaseOrderPdf,
  useReopenPurchaseOrder,
  useSendPurchaseOrder,
  useSuppliers,
} from "@/lib/api/inventory";
import { PurchaseOrderReadOnlyLines } from "../../inventory/_components/PurchaseOrderReadOnlyLines";
import { PurchaseOrdersEditModal } from "../../inventory/_components/PurchaseOrdersEditModal";
import { SendPurchaseOrderDialog } from "../../inventory/_components/SendPurchaseOrderDialog";
import { poStatusBadge } from "../../inventory/_components/PurchaseOrdersTab";
import {
  linePack,
  liveBillOf,
  type PurchaseOrder,
  type Supplier,
} from "../../inventory/_components/purchase-orders-shared";
import { createBillAction, poActions } from "./po-detail-logic";
import { LandedCharges } from "./LandedCharges";
import { PoReconciliation } from "./PoReconciliation";

/** A product row as a PO line picker and the receive modal read it. A FAMILY is a container, never a line (B1215 C7);
 *  a variant reads "<Parent> - <Variant>". */
const toPoProducts = (rows: unknown[] | undefined) =>
  sellableOnly<any>(rows ?? []).map((p: any) => ({
    id: p.id as string,
    name: displayProductName(p),
    variantName: p.variantName,
    nameIsWhole: p.nameIsWhole,
    sku: p.sku,
    unitsPerBox: p.unitsPerBox ?? null,
    currentStock: p.currentStock ?? null,
  }));

const errorStatus = (e: unknown): number | undefined =>
  (e as { response?: { status?: number } } | null)?.response?.status;

/** The purchase order detail page: header, lines, receipts history, linked bill and the actions
 *  the list row already offers (Edit / Send to supplier / Receive / Close) through the same modals, plus
 *  Mark as sent and Download PDF (W-1477 S3b). */
export function PurchaseOrderDetail({ id }: { id: string }) {
  const { setTitle } = usePageTitle();
  const { toast } = useToast();
  const { data, isLoading, isError, error, refetch } = usePurchaseOrder(id);
  const po = data as PurchaseOrder | undefined;
  const { data: suppliers = [] } = useSuppliers();
  const billsFlag = usePlanFlag("flag.ap_bills");
  const sendPO = useSendPurchaseOrder();
  const closePO = useClosePurchaseOrder();
  const cancelPO = useCancelPurchaseOrder();
  const reopenPO = useReopenPurchaseOrder();
  const [confirmingCancel, setConfirmingCancel] = React.useState(false);
  const pdf = usePurchaseOrderPdf();
  const [editing, setEditing] = React.useState(false);
  const [sending, setSending] = React.useState(false);
  // Receive is its own page (W-1482 D); it lands back here with ?received=1 to offer the supplier bill.
  const router = useRouter();
  const justReceived = useSearchParams()?.get("received") === "1";
  // The strip shows once: ?received=1 is cleared at once (reload and Back do not re-show it); Dismiss hides it.
  const [stripOpen, setStripOpen] = React.useState(false);
  React.useEffect(() => {
    if (!justReceived) return;
    setStripOpen(true);
    router.replace(`/purchase-orders/${id}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [justReceived, id]);

  React.useEffect(() => {
    setTitle(po?.poNumber ?? "Purchase Order");
  }, [setTitle, po?.poNumber]);

  // P-21: the screen reads the products of its OWN lines by id, deactivated ones included. The whole catalog is
  // read only once Edit is open: its add-line picker is still a list of every active product.
  const lineProductIds = (po?.items ?? []).map((i) => i.productId);
  const { data: lineRows } = useProductsByIds(lineProductIds);
  const { data: catalogData } = useProducts({ isActive: true, limit: 0 }, { enabled: editing });
  const products = toPoProducts(lineRows);
  const editProducts = React.useMemo(() => {
    if (!catalogData?.data) return [];
    const lines = toPoProducts(lineRows);
    const seen = new Set(lines.map((p) => p.id));
    return [...lines, ...toPoProducts(catalogData.data).filter((p) => !seen.has(p.id))];
  }, [catalogData, lineRows]);
  const catalogById = React.useMemo(
    () => new Map(products.map((p) => [p.id, p])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lineRows],
  ) as Map<
    string,
    { id: string; name?: string; unitsPerBox?: number | null; currentStock?: number | null }
  >;

  if (isLoading) {
    return (
      <div className="space-y-3 p-6" aria-busy="true">
        <Skeleton shape="block" height={48} />
        <Skeleton shape="block" height={160} />
        <Skeleton shape="block" height={96} />
      </div>
    );
  }

  if (isError || !po) {
    const notFound = errorStatus(error) === 404;
    return (
      <div className="p-6">
        <EmptyState
          title={notFound ? "Purchase order not found" : "Couldn't load this purchase order."}
          description={
            notFound
              ? "It may have been removed, or the link is wrong."
              : "Check your connection and try again."
          }
          action={
            notFound ? (
              <Link href="/purchase-orders" className="text-sm text-brand-500 hover:underline">
                Back to purchase orders
              </Link>
            ) : (
              <Button size="sm" variant="secondary" onClick={() => refetch()}>
                Retry
              </Button>
            )
          }
        />
      </div>
    );
  }

  const actions = poActions(po.status);
  const hidden = costHidden(po);
  const sendTo = poSendTo(po);
  const noEmailId = `po-no-email-${po.id}`;
  const markSent = () =>
    sendPO.mutate(
      { id: po.id },
      {
        onSuccess: () =>
          toast({ title: PO_SEND_WORDS.markedSent(po.poNumber), variant: "success" }),
        onError: () => toast({ title: PO_SEND_WORDS.markFailed(po.poNumber), variant: "error" }),
      },
    );
  // The signed URL opens without a sign-in; the PDF is drawn when asked, so it shows the PO as it is now.
  // R-610: the tab is claimed on the click, before the request (a tab opened after an await is stopped by popup
  // blockers), then pointed at the URL; a refused tab falls back to a download link, and a failure closes the tab.
  const downloadPdf = async () => {
    let tab: Window | null = null;
    try {
      tab = window.open("", "_blank");
      if (tab) tab.opener = null;
    } catch {
      tab = null;
    }
    try {
      const url = await pdf.mutateAsync(po.id);
      if (tab) {
        tab.location.href = url;
        return;
      }
      const link = document.createElement("a");
      link.href = url;
      link.download = `${po.poNumber}.pdf`;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch {
      tab?.close();
      toast({ title: PO_SEND_WORDS.pdfFailed(po.poNumber), variant: "error" });
    }
  };
  const liveBill = liveBillOf(po);
  const bill = liveBill ?? po.vendorBill ?? null;
  const canOpenBill = !!bill && planFlagVisible(billsFlag);
  const billAction = createBillAction(po, planFlagVisible(billsFlag));
  const receipts = po.receipts ?? [];
  // W-1477 S2b: a PO with a live supplier bill is not offered Cancel (the server refuses it too).
  const canCancel = actions.cancel && !liveBill;
  // W-1477 S2b: the lifecycle dates each transition stamps; POs from before show none.
  const lifecycle = [
    { label: "Sent", at: po.sentAt },
    { label: "Closed", at: po.closedAt },
    { label: "Cancelled", at: po.cancelledAt },
  ].filter((d): d is { label: string; at: string } => !!d.at);
  // A boxed product's cost is per PIECE: show it at 4dp like the lines table does.
  const boxedProductIds = new Set(
    (po.items ?? [])
      .filter((i) => linePack(i, Number(catalogById.get(i.productId)?.unitsPerBox ?? 0)) > 1)
      .map((i) => i.productId),
  );

  return (
    <div className="space-y-5 p-6">
      <PageHeader
        title={po.poNumber}
        subtitle={po.supplier?.name ?? undefined}
        action={
          <div className="flex flex-wrap items-center gap-2">
            {poStatusBadge(po.status)}
            {!hidden && <CostEye />}
            {actions.edit && !editing && (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Pencil className="h-4 w-4" />}
                onClick={() => setEditing(true)}
              >
                Edit
              </Button>
            )}
            {actions.send && !editing && !hidden && (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Send className="h-4 w-4" />}
                disabled={!sendTo}
                aria-describedby={sendTo ? undefined : noEmailId}
                onClick={() => setSending(true)}
              >
                {PO_SEND_WORDS.send}
              </Button>
            )}
            {actions.send && !editing && (
              <>
                <Button size="sm" variant="secondary" loading={sendPO.isPending} onClick={markSent}>
                  {PO_SEND_WORDS.markSent}
                </Button>
                <span className="text-xs text-navy/70">{PO_SEND_WORDS.markSentNote}</span>
              </>
            )}
            {actions.receive && !editing && (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<PackageCheck className="h-4 w-4" />}
                onClick={() => router.push(`/purchase-orders/${po.id}/receive`)}
              >
                Receive
              </Button>
            )}
            {actions.close && !editing && (
              <Button
                size="sm"
                variant="secondary"
                loading={closePO.isPending}
                onClick={() =>
                  closePO.mutate(po.id, {
                    onSuccess: () => toast({ title: "PO closed.", variant: "success" }),
                    onError: () => toast({ title: "Failed to close PO.", variant: "error" }),
                  })
                }
              >
                Close
              </Button>
            )}
            {actions.reopen && (
              <Button
                size="sm"
                variant="secondary"
                loading={reopenPO.isPending}
                onClick={() =>
                  reopenPO.mutate(po.id, {
                    onSuccess: (reopened: { status: string }) =>
                      toast({
                        title:
                          po.status === "CANCELLED" && reopened.status === "SENT"
                            ? `${po.poNumber} reopened. The supplier may think it's cancelled, so let them know it's on again.`
                            : reopened.status === "DRAFT"
                              ? `${po.poNumber} is a draft again. If the supplier already has it, press Mark as sent.`
                              : "PO reopened.",
                        variant: "success",
                      }),
                    onError: (e: unknown) =>
                      ownedErrorToast(toast, e, () => ({
                        title: genericToastCopy(
                          e,
                          "Couldn't reopen the purchase order. Refresh and try again.",
                        ),
                        variant: "error",
                      })),
                  })
                }
              >
                Reopen
              </Button>
            )}
            {canCancel && !editing && (
              <Button size="sm" variant="secondary" onClick={() => setConfirmingCancel(true)}>
                Cancel PO
              </Button>
            )}
            {!hidden && (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Download className="h-4 w-4" />}
                loading={pdf.isPending}
                onClick={downloadPdf}
              >
                {PO_SEND_WORDS.downloadPdf}
              </Button>
            )}
          </div>
        }
      />

      {actions.send && !hidden && !sendTo && (
        <p id={noEmailId} className="text-sm text-navy/70">
          {PO_SEND_WORDS.noEmail}
        </p>
      )}

      <dl className="grid grid-cols-2 gap-4 rounded-xl border border-surface-border bg-white p-4 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-xs font-medium text-navy/70">Supplier</dt>
          <dd className="font-medium text-navy">{po.supplier?.name ?? "—"}</dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-navy/70">Expected</dt>
          <dd className="text-navy">{po.expectedDate ? fmtCalendarDate(po.expectedDate) : "—"}</dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-navy/70">Total</dt>
          <dd className="font-medium text-navy" data-testid="po-total">
            {hidden ? <HiddenCost /> : <Cost>{formatMoney(poDisplayTotal(po))}</Cost>}
          </dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-navy/70">Bill</dt>
          <dd className="text-navy">
            {bill ? (
              <div className="space-y-0.5">
                {bill.status === "VOID" && (
                  <span className="block text-xs font-medium text-amber-700">Bill voided</span>
                )}
                {canOpenBill ? (
                  <Link
                    href={`/vendor-bills/${bill.id}`}
                    className="inline-flex items-center gap-1 text-brand-500 hover:underline"
                  >
                    <FileText className="h-4 w-4" /> Open bill {bill.billNumber}
                  </Link>
                ) : (
                  <span>
                    {bill.status === "VOID" ? "Voided" : "Billed"} ({bill.billNumber})
                  </span>
                )}
              </div>
            ) : (
              <span className="text-navy/70">No bill yet</span>
            )}
            {billAction && (
              <Link
                href={billAction.href}
                className="mt-1 inline-flex items-center gap-1 text-brand-500 hover:underline"
              >
                <FileText className="h-4 w-4" /> {billAction.label}
              </Link>
            )}
          </dd>
        </div>
      </dl>

      {stripOpen && billAction && (
        <div
          data-testid="po-received-strip"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800"
        >
          Received.
          <Link href={billAction.href} className="font-medium underline">
            {billAction.label}
          </Link>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setStripOpen(false)}
            className="ml-auto inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-green-800 hover:bg-green-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {lifecycle.length > 0 && (
        <p className="text-sm text-navy/70" data-testid="po-lifecycle">
          {lifecycle.map((d) => `${d.label} ${fmtDate(d.at)}`).join(" · ")}
        </p>
      )}

      {po.notes && (
        <p className="text-sm text-navy/70">
          <span className="font-medium">Notes:</span> {po.notes}
        </p>
      )}

      <section aria-labelledby="po-lines-h" className="space-y-2">
        <h3 id="po-lines-h" className="text-base font-semibold text-navy">
          Lines
        </h3>
        {!editing && (
          <PurchaseOrderReadOnlyLines
            items={po.items ?? []}
            catalogById={catalogById}
            status={po.status}
            costHidden={hidden}
          />
        )}
        {editing && (
          <PurchaseOrdersEditModal
            inline
            po={po}
            suppliers={suppliers as Supplier[]}
            products={editProducts}
            onClose={() => setEditing(false)}
          />
        )}
      </section>

      <PoReconciliation poId={po.id} nameById={catalogById} ownEye={hidden} />

      <LandedCharges po={po} />

      <section aria-labelledby="po-receipts-h" className="space-y-2">
        <h3 id="po-receipts-h" className="text-base font-semibold text-navy">
          Receipts
        </h3>
        {receipts.length === 0 ? (
          <p className="text-sm text-navy/70">Nothing received yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-surface-border bg-white">
            <table className="w-full text-xs">
              <thead className="bg-surface-raised text-navy/70">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Date</th>
                  <th className="px-3 py-2 text-left font-medium">Product</th>
                  <th className="px-3 py-2 text-left font-medium">Entry</th>
                  <th className="px-3 py-2 text-right font-medium">Qty (pcs)</th>
                  <th className="px-3 py-2 text-right font-medium">Unit cost</th>
                  <th className="px-3 py-2 text-left font-medium">Received by</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-border">
                {receipts.map((r) => (
                  <tr key={r.id}>
                    <td className="px-3 py-2 text-navy/70">{fmtDate(r.at)}</td>
                    <td className="px-3 py-2 font-medium text-navy">{r.productName ?? "—"}</td>
                    <td className="px-3 py-2 text-navy/70">
                      {r.kind === "REVERSAL" ? "Correction" : "Received"}
                    </td>
                    <td className="px-3 py-2 text-right text-navy/70">{r.quantity}</td>
                    <td className="px-3 py-2 text-right text-navy/70">
                      {hidden ? (
                        <HiddenCost />
                      ) : r.unitCost == null ? (
                        "—"
                      ) : (
                        <Cost>
                          {`$${r.unitCost.toFixed(boxedProductIds.has(r.productId) ? 4 : 2)}`}
                        </Cost>
                      )}
                    </td>
                    <td className="px-3 py-2 text-navy/70">{r.receivedBy?.username ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={confirmingCancel}
        onClose={() => setConfirmingCancel(false)}
        onConfirm={() =>
          cancelPO.mutate(po.id, {
            onSuccess: (cancelled: unknown) => {
              setConfirmingCancel(false);
              // B1549: the supplier may already hold the PO by email; say so, so the sender can tell them.
              const emailed = (cancelled as { supplierEmailed?: boolean } | undefined)
                ?.supplierEmailed;
              toast({
                title: emailed
                  ? `${po.poNumber} cancelled. The supplier was already emailed this order, so let them know it's cancelled.`
                  : "PO cancelled.",
                variant: "success",
              });
            },
            // B986: the server's refusal sentences reach the toast only through the closed copy map.
            onError: (e: unknown) =>
              toast({
                title: genericToastCopy(
                  e,
                  "Couldn't cancel the purchase order. Refresh and try again.",
                ),
                variant: "error",
              }),
          })
        }
        title="Cancel this purchase order?"
        description={`${po.poNumber} will be marked cancelled. Nothing was received against it, so no stock moves.${po.status === "SENT" ? " The supplier already has this PO by email." : ""} You can reopen it later.`}
        confirmLabel="Yes, cancel PO"
        cancelLabel="Keep PO"
        variant="danger"
        loading={cancelPO.isPending}
      />

      {sending && !hidden && (
        <SendPurchaseOrderDialog po={po} open={sending} onClose={() => setSending(false)} />
      )}
    </div>
  );
}
