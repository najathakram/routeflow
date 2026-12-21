"use client";

import * as React from "react";
import Link from "next/link";
import * as Tabs from "@radix-ui/react-tabs";
import { refundAmountOf } from "@routeflow/returns";
import { Badge, Card, EmptyState, cn, type BadgeStatus } from "@routeflow/ui/web";
import { useDeniedGroupsState } from "@/lib/api/my-permissions";
import { usePlanFlag } from "@/lib/api/plan-flags";
import { useReturns, type ReturnReason } from "@/lib/api/returns";
import { useAuth } from "@/lib/auth-context";
import { fmtDate } from "@/lib/formatting";
import { formatMoney } from "@/lib/format";
import { planFlagVisible } from "@/lib/plan-gated-nav";

/**
 * W-2479: the customer page's Returns tab, a read-only list of this customer's returns (GET /returns?customerId=).
 * Both halves render NOTHING unless the user is staff, the plan has `flag.returns` and (for an operator) the ORDERS
 * permission is on, the same three gates the server applies to /returns.
 */
const PAGE = 50;

const REASON_LABELS: Record<ReturnReason, string> = {
  DAMAGED: "Damaged",
  WRONG_ITEM: "Wrong item",
  EXCESS_ORDER: "Excess / overdelivery",
  CUSTOMER_REFUSED: "Customer refused",
  QUALITY_ISSUE: "Quality issue",
};

function useCustomerReturns(customerId: string) {
  const { user } = useAuth();
  const staff = user?.role === "OPERATOR" || user?.role === "TENANT_ADMIN";
  const flag = usePlanFlag("flag.returns", { enabled: staff });
  const { denied, pending } = useDeniedGroupsState();
  const allowed = staff && planFlagVisible(flag) && !pending && !denied.includes("ORDERS");
  const query = useReturns({ customerId, kind: "ALL", limit: PAGE }, { enabled: allowed });
  return { allowed, query };
}

export function CustomerReturnsTabTrigger({ customerId }: { customerId: string }) {
  const { allowed, query } = useCustomerReturns(customerId);
  if (!allowed) return null;
  const total = query.data?.meta?.total ?? 0;
  return (
    <Tabs.Trigger
      value="returns"
      className={cn(
        "-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-3 text-sm font-medium transition-colors",
        "border-transparent text-navy/70 hover:text-navy",
        "data-[state=active]:border-brand-500 data-[state=active]:text-navy",
      )}
    >
      Returns{total > 0 ? ` (${total})` : ""}
    </Tabs.Trigger>
  );
}

export function CustomerReturnsTabContent({ customerId }: { customerId: string }) {
  const { allowed, query } = useCustomerReturns(customerId);
  if (!allowed) return null;
  const returns = query.data?.data ?? [];
  const total = query.data?.meta?.total ?? returns.length;
  return (
    <Tabs.Content value="returns" className="mt-5 focus:outline-none">
      {query.isError ? (
        <p role="alert" className="text-sm text-danger">
          Couldn&apos;t load this customer&apos;s returns.
        </p>
      ) : query.isLoading ? (
        <p className="text-sm text-navy/60">Loading returns…</p>
      ) : returns.length === 0 ? (
        <EmptyState
          variant="returns"
          title="No returns yet"
          description="Returns for this customer will appear here."
        />
      ) : (
        <Card title="Returns">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-navy/60">
                  <th className="py-2 pr-4">Return</th>
                  <th className="py-2 pr-4">Order</th>
                  <th className="py-2 pr-4">Date</th>
                  <th className="py-2 pr-4">Reason</th>
                  <th className="py-2 pr-4">Status</th>
                  <th className="py-2 text-right">Refund</th>
                </tr>
              </thead>
              <tbody>
                {returns.map((ret) => {
                  const amount = refundAmountOf(ret.refundAmount);
                  return (
                    <tr key={ret.id} data-testid="customer-return-row" className="border-t">
                      <td className="py-2 pr-4">
                        <Link
                          href={`/returns/${ret.id}`}
                          className="font-mono font-medium text-brand-600 hover:underline"
                        >
                          #{ret.returnNumber}
                        </Link>
                      </td>
                      <td className="py-2 pr-4">
                        {ret.order ? (
                          <Link
                            href={`/orders/${ret.order.id}`}
                            className="text-brand-600 hover:underline"
                          >
                            {ret.order.orderNumber}
                          </Link>
                        ) : (
                          "\u2014"
                        )}
                      </td>
                      <td className="py-2 pr-4">{fmtDate(ret.createdAt)}</td>
                      <td className="py-2 pr-4">{REASON_LABELS[ret.reason] ?? ret.reason}</td>
                      <td className="py-2 pr-4">
                        <Badge status={ret.status as BadgeStatus} />
                      </td>
                      <td className="money py-2 text-right">
                        {amount !== null ? formatMoney(amount) : "\u2014"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {total > returns.length && (
            <p className="mt-3 text-xs text-navy/60">
              Showing {returns.length} of {total}. Open Returns to find the rest.
            </p>
          )}
        </Card>
      )}
    </Tabs.Content>
  );
}
