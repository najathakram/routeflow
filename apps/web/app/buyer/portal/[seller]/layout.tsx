"use client";

import * as React from "react";
import { useParams, useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { useBuyerAuth } from "@/lib/buyer-auth-context";
import { resolveSellerRoute } from "@/lib/buyer-seller-route";

/**
 * The one guard for every page under /buyer/portal/[seller]. Children render once the active
 * seller matches the URL, so no page query runs under another seller. A listed ACTIVE seller is
 * activated here; anything else opens the sellers list.
 */
export default function SellerLayout({ children }: { children: React.ReactNode }) {
  const params = useParams();
  const router = useRouter();
  const { sellers, activeSeller, sellersStatus, setActiveSeller } = useBuyerAuth();
  const slug = params.seller as string;

  const route = resolveSellerRoute({ slug, sellers, active: activeSeller, sellersStatus });
  const activateTarget = route.kind === "activate" ? route.seller : null;

  React.useEffect(() => {
    if (activateTarget) setActiveSeller(activateTarget);
  }, [activateTarget, setActiveSeller]);

  const goToHub = route.kind === "hub";
  React.useEffect(() => {
    if (goToHub) {
      router.replace(
        sellersStatus === "ready" ? "/buyer/portal?notice=seller-not-linked" : "/buyer/portal",
      );
    }
  }, [goToHub, sellersStatus, router]);

  if (route.kind === "render") return <>{children}</>;

  return (
    <div data-testid="seller-route-spinner" className="flex items-center justify-center py-16">
      <Loader2 className="h-8 w-8 animate-spin text-buyer-500" />
    </div>
  );
}
