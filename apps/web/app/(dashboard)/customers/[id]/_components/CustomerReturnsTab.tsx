"use client";

import * as React from "react";
import Link from "next/link";
import * as Tabs from "@radix-ui/react-tabs";
import { refundAmountOf } from "@routeflow/returns";
import { Badge, Button, Card, EmptyState, cn, type BadgeStatus } from "@routeflow/ui/web";
import { useDeniedGroupsState } from "@/lib/api/my-permissions";
import { usePlanFlag } from "@/lib/api/plan-flags";
import { useReturns } from "@/lib/api/returns";
import { REASON_LABELS, resolutionLabel } from "@/lib/return-labels";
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

export function useReturnsAllowed() {
  const { user } = useAuth();
  const staff = user?.role === "OPERATOR" || user?.role === "TENANT_ADMIN";
  const flag = usePlanFlag("flag.returns", { enabled: staff });
  const { denied, pending } = useDeniedGroupsState();
  return staff && planFlagVisible(flag) && !pending && !denied.includes("ORDERS");
}

export function CustomerReturnsTabTrigger({ customerId }: { customerId: string }) {
  const allowed = useReturnsAllowed();
  // One row only: the tab needs the count, and this mounts on every customer page view.
  const { data } = useReturns({ customerId, kind: "ALL", limit: 1 }, { enabled: allowed });
  if (!allowed) return null;
  const total = data?.meta?.total ?? 0;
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

type ContentProps = { customerId: string; businessName: string };

export function CustomerReturnsTabContent(props: ContentProps) {
  if (!useReturnsAllowed()) return null;
  return (
    <Tabs.Content value="returns" className="mt-5 focus:outline-none">
      {/* Radix mounts children only while the tab is open, so the list is fetched only then. */}
      <ReturnsList {...props} />
    </Tabs.Content>
  );
}

function ReturnsList({ customerId, businessName }: ContentProps) {
  const query = useReturns({ customerId, kind: "ALL", limit: PAGE });
  const returns = query.data?.data ?? [];
  const total = query.data?.meta?.total ?? returns.length;
  return (
    <>
      {query.isError ? (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-danger">
            Couldn&apos;t load this customer&apos;s returns. Check your connection, then try again.
          </p>
          <Button variant="secondary" size="sm" onClick={() => query.refetch()}>
            Try again
          </Button>
        </div>
      ) : query.isLoading ? (
        <p role="status" className="text-sm text-navy/60">
          Loading returns…
        </p>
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
                        <Badge status={ret.status as BadgeStatus} label={resolutionLabel(ret)} />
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
              Showing {returns.length} of {total}.{" "}
              <Link
                href={`/returns?search=${encodeURIComponent(businessName)}`}
                className="text-brand-600 hover:underline"
              >
                Search Returns for {businessName}
              </Link>
              . Returns recorded while editing an order are not listed there; open the order to see
              them.
            </p>
          )}
        </Card>
      )}
    </>
  );
}
