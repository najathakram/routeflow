"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { Button } from "@routeflow/ui/web";
import { useQueryClient } from "@tanstack/react-query";
import { useInvoice } from "@/lib/api/invoices";
import { MY_PERMISSIONS_KEY } from "@/lib/api/my-permissions";
import { usePageTitle } from "@/lib/page-title-context";
import { STAFF_ACCESS_COPY, useStaffAccess } from "@/lib/staff-access";
import { LimitedInvoice } from "./LimitedInvoice";
import { LimitedCustomer, LimitedProduct, RecordState } from "./LimitedRecords";

const ID = "[0-9a-f]{8}-[0-9a-f-]{27}";
/** W-3531: what an invoicing access opens. A list of what IS open, so a page added later is closed until it is named here. */
const OPEN = new RegExp(
  `^/(invoices|invoices/new|invoices/${ID}|customers|customers/${ID}|products|products/${ID}|settings)$`,
  "i",
);
export const isOpenPage = (path: string): boolean => OPEN.test(path);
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

/** Hands the page through, always from the same place: a page that is open to him is never rebuilt. */
export function StaffAccessPages({
  limited,
  children,
}: {
  limited: boolean;
  children: React.ReactNode;
}) {
  const { pricesOpen } = useStaffAccess();
  const pathname = usePathname();
  const router = useRouter();
  const next = limited ? LEADS_TO[pathname] : undefined;
  React.useEffect(() => {
    if (next) router.replace(next);
  }, [next, router]);

  const draftId = limited ? EDIT.exec(pathname)?.[1] : undefined;
  const draft = useInvoice(draftId ?? "");
  // read before his access changed, it doesn't say whose draft it is: ask once, and the page stays meanwhile
  const { refetch } = draft;
  const unsaid = !!draft.data && draft.data.editableByMe === undefined;
  React.useEffect(() => {
    if (unsaid) void refetch();
  }, [unsaid, refetch]);
  if (next) return null;
  const [, section, id] = (limited && RECORD.exec(pathname)) || [];
  const Page = section && RECORD_PAGE[section.toLowerCase() as keyof typeof RECORD_PAGE];
  const closed = limited && !draftId && !OPEN.test(pathname);
  const instead = draftId ? insteadOfEdit(draft, pricesOpen) : closed ? <ClosedPage /> : null;
  return <>{Page ? <Page key={id} id={id!} /> : (instead ?? children)}</>;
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
      <p className="text-sm text-navy/70">{STAFF_ACCESS_COPY.askAdmin}</p>
      <Button variant="secondary" href="/invoices" className="min-h-11">
        {STAFF_ACCESS_COPY.goToInvoices}
      </Button>
    </div>
  );
}

/**
 * A draft this person saved opens for changes: the server says which (`editableByMe`) and checks again on save. With the
 * admin's switch every invoice does (W-3599), and the page itself says why one can't be changed. Null: the page itself.
 */
function insteadOfEdit(query: ReturnType<typeof useInvoice>, pricesOpen?: boolean) {
  const { data } = query;
  if (!data) return <RecordState query={query} what="invoice" back="/invoices" />;
  const opens = pricesOpen || (data.status === "DRAFT" && data.editableByMe !== false);
  return opens ? null : <ClosedPage />;
}
