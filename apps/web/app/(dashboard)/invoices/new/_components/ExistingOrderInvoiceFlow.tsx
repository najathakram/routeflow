"use client";

import { orderLineName } from "@/lib/product-display";
import * as React from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, Loader2 } from "lucide-react";
import { Button, Card, useToast, badgeStatusLabel } from "@routeflow/ui/web";
import { useCreateInvoiceFromOrder } from "@/lib/api/invoices";
import { useUninvoicedOrders } from "@/lib/api/orders";
import { type Customer } from "@/lib/api/customers";
import { SplitInvoiceModal } from "../../../orders/_components/SplitInvoiceModal";
import { toSplitInvoiceLine, type SplitInvoiceLine } from "@/lib/split-invoice-line";
import { fmt } from "@/lib/formatting";
import { codedToastCopy } from "@/lib/generic-toast-copy";
import { CustomerSearch } from "./CustomerSearch";
import { useInvoiceLicenseGuard } from "./InvoiceLicenseGuard";

// ─── Bill an order (moved out of page.tsx, W-1870 PR-10 commit 1; behaviour unchanged) ───

export function ExistingOrderInvoiceFlow({ onBack }: { onBack: () => void }) {
  const router = useRouter();
  const { toast } = useToast();
  const [customer, setCustomer] = React.useState<Customer | null>(null);
  const { orders, isLoading } = useUninvoicedOrders(customer?.id);
  const createFromOrder = useCreateInvoiceFromOrder();
  const licenseGuard = useInvoiceLicenseGuard(customer); // no form lines here, so no Remove exit
  const [splitOrder, setSplitOrder] = React.useState<{
    id: string;
    orderNumber: string | null;
    items: SplitInvoiceLine[];
  } | null>(null);

  const billWhole = (orderId: string) => {
    createFromOrder.mutate(orderId, {
      // W4: createInvoiceFromOrder returns Invoice[] (a mixed regulated order splits
      // into siblings). Open the primary (standard/first) invoice.
      onSuccess: (invoices: any) => {
        const inv = Array.isArray(invoices) ? invoices[0] : invoices;
        if (!inv) return;
        toast({ title: "Invoice created", variant: "success" });
        router.push(`/invoices/${inv.id}`);
      },
      onError: (err: any) => {
        if (licenseGuard.handle(err, () => billWhole(orderId), orderId)) return; // C-1: the License modal, ORDER scope
        toast({
          title: "Could not create the invoice",
          description: codedToastCopy(err) ?? undefined,
          variant: "error",
        });
      },
    });
  };

  return (
    <div className="pb-24">
      <div className="mx-auto max-w-2xl space-y-5 p-6">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
        >
          <ArrowLeft className="h-4 w-4" /> Back
        </button>
        <h1 className="text-2xl font-bold text-navy">Bill an order</h1>
        <Card title="Customer *">
          <CustomerSearch value={customer} onSelect={setCustomer} scope="all" />
        </Card>
        {customer && (
          <Card title="Open orders ready to bill">
            {isLoading ? (
              <div className="flex justify-center py-8">
                <Loader2 className="h-5 w-5 animate-spin text-brand-500" />
              </div>
            ) : orders.length === 0 ? (
              <p className="py-6 text-center text-sm text-navy/70">
                No un-invoiced orders for this customer. Use “New invoice” to add products.
              </p>
            ) : (
              <ul className="divide-y divide-surface-border">
                {orders.map((o) => (
                  <li key={o.id} className="flex flex-wrap items-center gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-navy">{o.orderNumber}</p>
                      <p className="text-xs text-navy/70">
                        {o.lineItems.length} item{o.lineItems.length !== 1 ? "s" : ""} ·{" "}
                        {fmt(o.total)} · {badgeStatusLabel(o.status)}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        setSplitOrder({
                          id: o.id,
                          orderNumber: o.orderNumber,
                          items: (o.lineItems ?? []).map((li) =>
                            toSplitInvoiceLine(li, orderLineName(li) ?? "Item"),
                          ),
                        })
                      }
                    >
                      Choose items…
                    </Button>
                    <Button
                      size="sm"
                      loading={createFromOrder.isPending}
                      onClick={() => billWhole(o.id)}
                    >
                      Bill whole order
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
      </div>
      {splitOrder && (
        <SplitInvoiceModal
          isOpen={!!splitOrder}
          orderId={splitOrder.id}
          orderNumber={splitOrder.orderNumber}
          items={splitOrder.items}
          onClose={() => setSplitOrder(null)}
          onCreated={(invoiceId: string) => {
            setSplitOrder(null);
            router.push(`/invoices/${invoiceId}`);
          }}
        />
      )}
      {licenseGuard.dialog}
    </div>
  );
}
