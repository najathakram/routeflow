import * as React from "react";
import { Avatar, Badge } from "@routeflow/ui/web";
import type { Customer } from "@/lib/api/customers";
import { fmtDate } from "@/lib/formatting";
import { CustomerToCollectChip } from "./CustomerToCollectChip";
import type { CustomerStatus } from "../../_components/walk-in-protection";

/** The customer page's heading: name, badges and the line under them. */
export function CustomerHeading({
  customer,
  isRemoved,
  status,
  tierLabel,
  routeName,
  toCollect,
}: {
  customer: Customer;
  isRemoved: boolean;
  status: CustomerStatus;
  tierLabel: string;
  routeName?: string;
  toCollect?: React.ComponentProps<typeof CustomerToCollectChip>["summary"];
}) {
  return (
    <div className="flex items-center gap-3.5">
      <Avatar name={customer.businessName} size="lg" className="h-[42px] w-[42px] text-sm" />
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-2xl font-bold text-navy">{customer.businessName}</h1>
          {(customer.customerNumber || customer.zohoContactId) && (
            <span className="text-base text-navy/70 [overflow-wrap:anywhere]">
              {customer.customerNumber
                ? `#${customer.customerNumber}`
                : `Imported ID ${customer.zohoContactId}`}
            </span>
          )}
          {isRemoved ? <Badge variant="danger" label="Removed" /> : <Badge status={status} />}
          <Badge variant="neutral" label={`${tierLabel} pricing`} />
          <Badge
            variant="neutral"
            label={customer.customerType === "individual" ? "Individual" : "Business"}
          />
          <CustomerToCollectChip customerId={customer.id} summary={toCollect} />
        </div>
        <p className="mt-1 text-sm text-navy/70">
          {[customer.contactName, `Customer since ${fmtDate(customer.createdAt)}`, routeName]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </div>
    </div>
  );
}
