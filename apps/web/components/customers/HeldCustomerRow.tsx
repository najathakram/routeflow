"use client";

import * as React from "react";
import Link from "next/link";
import { useUpdateCustomerStatus } from "@/lib/api/customers";
import type { HeldMatches } from "@/lib/api/sellable-customers";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { useAuth } from "@/lib/auth-context";
import { seesStaffControls } from "@/lib/default-unit-line";
import { WriteButton } from "@/lib/read-only-gate";

/* Who is offered Activate: the roles the API's `@Roles(OPERATOR)` lets through (seesStaffControls: OPERATOR and the
 * admins above it), minus an operator whose CUSTOMERS group is off. The server stays the authority. */

function ActivateButton({ id }: { id: string }) {
  const { user } = useAuth();
  const update = useUpdateCustomerStatus();
  const denied = useDeniedGroups();
  if (denied.includes("CUSTOMERS")) return null;
  if (!seesStaffControls(user?.role)) return null;
  return (
    <WriteButton
      type="button"
      size="sm"
      variant="secondary"
      className="min-h-[44px] lg:min-h-0"
      loading={update.isPending}
      onClick={() => update.mutate({ id, status: "ACTIVE" })}
    >
      Activate
    </WriteButton>
  );
}

/**
 * W-1918: the ONE row a search draws when its only matches are customers a sale cannot start with (inactive or
 * suspended). One match: it names the customer and its state, with Activate (inactive only, and only for roles that may already activate;
 * the same `PATCH /customers/:id/status` the Customers page uses) and a link to the customer. Several: the count sentence, or, when one of them is named exactly as typed, that customer with a line saying how many more match.
 * A suspended customer is link-only: Activate stays on the customer page. A picker that draws this row offers no `Add as a new customer`: that would be a duplicate.
 */
export function HeldCustomerRow({ held }: { held: HeldMatches }) {
  const one = held.one ?? held.exactRow ?? null;
  if (!one) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
        <p role="status" className="text-sm text-navy/70">
          {held.text}
        </p>
        <Link
          href="/customers"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-[44px] items-center text-sm font-medium text-brand-600 hover:underline lg:min-h-0"
        >
          Open Customers
        </Link>
      </div>
    );
  }
  const more = held.exactRow && !held.one ? held.count - 1 : 0;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm text-navy/70"
    >
      <span className="min-w-0 break-words">{`${one.businessName} is ${one.status.toLowerCase()}.`}</span>
      {one.status === "INACTIVE" && <ActivateButton id={one.id} />}
      <Link
        href={`/customers/${one.id}`}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-[44px] items-center font-medium text-brand-600 hover:underline lg:min-h-0"
      >
        Open customer
      </Link>
      {more > 0 && (
        <>
          <span className="basis-full">{`${more} more ${more === 1 ? "matches" : "match"}.`}</span>
          <Link
            href={`/customers?search=${encodeURIComponent(held.search ?? "")}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-[44px] items-center text-sm font-medium text-brand-600 hover:underline lg:min-h-0"
          >
            Open Customers
          </Link>
        </>
      )}
    </div>
  );
}
