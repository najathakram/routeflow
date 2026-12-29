"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { useInvoice } from "@/lib/api/invoices";
import { usePageTitle } from "@/lib/page-title-context";
import { STAFF_ACCESS_COPY } from "@/lib/staff-access";
import { LimitedInvoice } from "./LimitedInvoice";
import { LimitedCustomer, LimitedProduct } from "./LimitedRecords";

const ID = "[0-9a-f]{8}-[0-9a-f-]{27}";
/** W-3531: what an invoicing access opens. A list of what IS open, so a page added later is closed until it is named here. */
const OPEN = new RegExp(
  `^/(invoices|invoices/new|invoices/${ID}|customers|customers/${ID}|products|products/${ID}|settings|get-the-app)$`,
  "i",
);
const EDIT = new RegExp(`^/invoices/(${ID})/edit$`, "i");
/** The records with a page of their own: the full ones read money, routes and costs. */
const RECORD = new RegExp(`^/(invoices|customers|products)/(${ID})$`, "i");
const RECORD_PAGE = {
  invoices: LimitedInvoice,
  customers: LimitedCustomer,
  products: LimitedProduct,
};
/** Addresses that lead to an open page. */
const LEADS_TO: Record<string, string> = {
  "/dashboard": "/invoices",
  "/customers/new": "/customers?action=new",
};

export function StaffAccessPages({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const next = LEADS_TO[pathname];
  React.useEffect(() => {
    if (next) router.replace(next);
  }, [next, router]);

  if (next) return null;
  const draftId = EDIT.exec(pathname)?.[1];
  if (draftId) return <OwnDraftOnly id={draftId}>{children}</OwnDraftOnly>;
  const [, section, id] = RECORD.exec(pathname) ?? [];
  if (id) {
    const Page = RECORD_PAGE[section.toLowerCase() as keyof typeof RECORD_PAGE];
    return <Page key={id} id={id} />;
  }
  return OPEN.test(pathname) ? <>{children}</> : <ClosedPage />;
}

function ClosedPage() {
  const { setTitle } = usePageTitle();
  React.useEffect(() => setTitle("RouteFlow"), [setTitle]);
  return (
    <div className="flex flex-col items-center gap-4 p-12 text-center">
      <p className="text-base font-medium text-navy">{STAFF_ACCESS_COPY.closedPage}</p>
      <Button variant="secondary" href="/invoices" className="min-h-11">
        {STAFF_ACCESS_COPY.goToInvoices}
      </Button>
    </div>
  );
}

export function LimitedSpinner() {
  return (
    <div className="flex items-center justify-center p-12">
      <Loader2 className="h-8 w-8 animate-spin text-navy/70" aria-label="Loading" />
    </div>
  );
}

/** Only a draft this person saved opens for changes: the server says which (`editableByMe`) and checks again on save. */
function OwnDraftOnly({ id, children }: { id: string; children: React.ReactNode }) {
  const { data: invoice, isLoading } = useInvoice(id);
  if (isLoading) return <LimitedSpinner />;
  return invoice?.status === "DRAFT" && invoice.editableByMe ? <>{children}</> : <ClosedPage />;
}
