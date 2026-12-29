"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { useQueryClient } from "@tanstack/react-query";
import { useInvoice } from "@/lib/api/invoices";
import { MY_PERMISSIONS_KEY } from "@/lib/api/my-permissions";
import { usePageTitle } from "@/lib/page-title-context";
import { STAFF_ACCESS_COPY } from "@/lib/staff-access";

const ID = "[0-9a-f]{8}-[0-9a-f-]{27}";
/** W-3531: what an invoicing access opens. A list of what IS open, so a page added later is closed until it is named here. */
const OPEN = new RegExp(
  `^/(invoices|invoices/new|invoices/${ID}|customers|customers/${ID}|products|products/${ID}|settings)$`,
  "i",
);
export const isOpenPage = (path: string): boolean => OPEN.test(path);
const EDIT = new RegExp(`^/invoices/(${ID})/edit$`, "i");
/** Addresses that lead to an open page. */
const LEADS_TO: Record<string, string> = {
  "/dashboard": "/invoices",
  "/customers/new": "/customers?action=new",
};

/** Hands the page through, always from the same place: a page that is open to him is never rebuilt. */
export function StaffAccessPages({
  limited,
  children,
}: {
  limited: boolean;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const next = limited ? LEADS_TO[pathname] : undefined;
  React.useEffect(() => {
    if (next) router.replace(next);
  }, [next, router]);

  const draftId = limited ? EDIT.exec(pathname)?.[1] : undefined;
  const draft = useInvoice(draftId ?? "");
  if (next) return null;
  const closed = limited && !draftId && !OPEN.test(pathname);
  const instead = draftId ? insteadOfDraft(draft) : closed ? <ClosedPage /> : null;
  return <>{instead ?? children}</>;
}

function ClosedPage() {
  const { setTitle } = usePageTitle();
  React.useEffect(() => setTitle("RouteFlow", { pageHasH1: true }), [setTitle]);
  // The admin may have opened it since: ask once.
  const qc = useQueryClient();
  React.useEffect(() => void qc.invalidateQueries({ queryKey: MY_PERMISSIONS_KEY }), [qc]);
  return (
    <div role="alert" className="flex flex-col items-center gap-4 p-12 text-center">
      <h1 className="text-base font-medium text-navy">{STAFF_ACCESS_COPY.closedPage}</h1>
      <Button variant="secondary" href="/invoices" className="min-h-11">
        {STAFF_ACCESS_COPY.goToInvoices}
      </Button>
    </div>
  );
}

/**
 * Only a draft this person saved opens for changes: the server says which (`editableByMe`) and checks again on save.
 * Null: the page itself.
 */
function insteadOfDraft({
  data,
  isLoading,
  error,
  isFetching,
  refetch,
}: ReturnType<typeof useInvoice>) {
  if (isLoading)
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="h-8 w-8 animate-spin text-navy/70" aria-label="Loading" />
      </div>
    );
  // 403 and 404 are answers (not his, or gone); anything else is a read that failed
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  if (!data && error && status !== 403 && status !== 404)
    return (
      <div role="alert" className="flex flex-col items-center gap-4 p-12 text-center">
        <p className="text-base font-medium text-navy">{STAFF_ACCESS_COPY.draftFailed}</p>
        <Button
          variant="secondary"
          className="min-h-11"
          loading={isFetching}
          onClick={() => void refetch()}
        >
          Try again
        </Button>
      </div>
    );
  if (data?.status !== "DRAFT") return <ClosedPage />;
  // an answer from before his access changed doesn't say whose draft it is: the page stays until the next one does
  return data.editableByMe || (data.editableByMe === undefined && isFetching) ? null : (
    <ClosedPage />
  );
}
