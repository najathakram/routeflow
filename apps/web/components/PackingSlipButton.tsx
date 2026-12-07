"use client";

import * as React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { Printer } from "lucide-react";
import { Button, useToast } from "@routeflow/ui/web";
import { mayPrintPackingSlip } from "@routeflow/types";
import { usePackingSlips } from "@/lib/api/orders";
import { useMyPermissions } from "@/lib/api/my-permissions";
import { useOptionalAuth } from "@/lib/auth-context";
import { printPdfBlob } from "@/lib/print-pdf-blob";

const SETTINGS_HREF = "/settings#packing-slips";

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
  // Null-safe (useRouter throws when no app router is mounted): fall back to a plain navigation.
  const router = React.useContext(AppRouterContext);
  if (!mayPrintPackingSlip(perms.data, invoiceId ? "invoice" : "order") || (!orderId && !invoiceId))
    return null;

  const what = invoiceId ? "invoice" : "order";
  const print = async () => {
    try {
      const res = await slips.mutateAsync(
        invoiceId ? { invoiceIds: [invoiceId] } : { orderIds: [orderId as string] },
      );
      if (!res.blob) {
        // I-213: only a business admin can change the setting (PUT /policies is TENANT_ADMIN), so only
        // an admin gets the link; everyone else is told who to ask.
        const isAdmin = perms.data?.role === "TENANT_ADMIN";
        toast({
          title: "No packing slip to print",
          description: isAdmin
            ? `This ${what} has no slip: packing slips are set to carrier orders only.`
            : `This ${what} has no slip: packing slips are set to carrier orders only. Ask a business admin to turn on packing slips for every order in Settings.`,
          variant: "error",
          ...(isAdmin
            ? {
                action: {
                  label: "Turn on packing slips for every order",
                  onClick: () =>
                    router ? router.push(SETTINGS_HREF) : window.location.assign(SETTINGS_HREF),
                },
              }
            : {}),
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
