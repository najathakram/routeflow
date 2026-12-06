"use client";

import * as React from "react";
import { Printer } from "lucide-react";
import { Button, useToast } from "@routeflow/ui/web";
import { mayPrintPackingSlip } from "@routeflow/types";
import { usePackingSlips } from "@/lib/api/orders";
import { useMyPermissions } from "@/lib/api/my-permissions";
import { useOptionalAuth } from "@/lib/auth-context";
import { printPdfBlob } from "@/lib/print-pdf-blob";

/**
 * IF-6a: print a packing slip (to pack) for ONE order or ONE invoice. An invoice's slip lists that
 * invoice's own lines. Shown to admins and to operators holding ORDERS or DISPATCH; everyone else
 * (and a permissions read still pending) gets no button at all, not a disabled one. Read-only: the
 * slip never ships, moves stock or touches a payment.
 */
export function PackingSlipButton({
  orderId,
  invoiceId,
}: {
  orderId?: string;
  invoiceId?: string;
}) {
  const user = useOptionalAuth()?.user;
  const perms = useMyPermissions(user?.id, { enabled: !!user });
  const slips = usePackingSlips();
  const { toast } = useToast();
  if (!mayPrintPackingSlip(perms.data, invoiceId ? "invoice" : "order") || (!orderId && !invoiceId))
    return null;

  const what = invoiceId ? "invoice" : "order";
  const print = async () => {
    try {
      const res = await slips.mutateAsync(
        invoiceId ? { invoiceIds: [invoiceId] } : { orderIds: [orderId as string] },
      );
      if (!res.blob) {
        toast({
          title: "No packing slip to print",
          description: `This ${what} has no slip: only carrier orders have them unless your admin turns them on for every order.`,
          variant: "error",
        });
        return;
      }
      printPdfBlob(res.blob);
    } catch {
      toast({
        title: "Failed to generate the packing slip",
        description: "Please try again.",
        variant: "error",
      });
    }
  };

  return (
    <Button
      size="sm"
      variant="secondary"
      leftIcon={<Printer className="h-3.5 w-3.5" />}
      onClick={() => void print()}
      loading={slips.isPending}
      data-testid="packing-slip-button"
    >
      Packing slip
    </Button>
  );
}
