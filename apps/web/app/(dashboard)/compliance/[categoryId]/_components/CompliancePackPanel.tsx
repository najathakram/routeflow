"use client";

import * as React from "react";
import Link from "next/link";
import * as Tabs from "@radix-ui/react-tabs";
import { Download, FileText, RefreshCcw } from "lucide-react";
import { Badge, Button, Card, cn, useToast } from "@routeflow/ui/web";
import { isLicenceExpired } from "@routeflow/types";
import { useAuth } from "@/lib/auth-context";
import { useDeniedGroupsState, usePermissionsReadFailed } from "@/lib/api/my-permissions";
import { CostEye, useCostDisplay } from "@/components/cost/CostDisplay";
import { HiddenCost } from "@/components/HiddenCost";
import {
  useOnTenantToday,
  useTenantTimeZone,
  useTenantTimeZoneQuery,
  useTenantToday,
} from "@/lib/tenant-timezone";
import { monthsOfTenantDay } from "@/lib/calendar-date";
import { dayStampZone, fmt, fmtCalendarDate, fmtDate } from "@/lib/formatting";
import { unitsLabel } from "@/lib/stock-label";
import { CostPerBox } from "@/components/CostPerBox";
import {
  useTobaccoInventory,
  useTobaccoPurchases,
  useTobaccoSales,
  useTobaccoReports,
  useTobaccoSettings,
  useUpdateTobaccoSettings,
  useGenerateTobaccoReport,
  fetchTobaccoReportUrl,
  type TobaccoReport,
} from "@/lib/api/tobacco";

/**
 * W-2234: values need cost permission. A pending or failed permissions read means the rights are unknown, so it reads
 * as hidden (never a $0.00 for a withheld value); the server refuses what the screen did not.
 */
function useNoCostRight(): boolean {
  const { denied, pending } = useDeniedGroupsState();
  const failed = usePermissionsReadFailed();
  return pending || failed || denied.includes("PRICING");
}

/** Values stay out of the page without the right, or while the page's eye hides them (W-3689). */
function useCostHidden(): boolean {
  const { shown } = useCostDisplay();
  return useNoCostRight() || !shown;
}

function monthLabel(year: number, month: number) {
  return `${year}-${String(month).padStart(2, "0")}`;
}

/**
 * Tobacco compliance pack — transplanted from the retired standalone `/tobacco`
 * page (2026-08-24 consolidation). Mounts only inside the Tobacco section's
 * dashboard (`compliance/[categoryId]/page.tsx`), and only for tenants with the
 * `tobacco_dealer` addon — the parent gates the mount; this panel performs no
 * addon check of its own. KPI cards and the monthly purchases/sales chart are
 * NOT duplicated here — the section dashboard already renders its own ledger
 * KPIs/chart. All hooks come from `@/lib/api/tobacco` unchanged, so the monthly
 * `TobaccoReport` output stays byte-identical to the old standalone page.
 */
export function CompliancePackPanel({ categoryId: _categoryId }: { categoryId: string }) {
  const { user } = useAuth();

  return (
    <Card title="Tobacco compliance pack">
      <Tabs.Root defaultValue="reports">
        <div className="mb-2 flex justify-end">
          <CostEye />
        </div>
        <Tabs.List className="flex gap-1 border-b border-surface-border">
          {[
            { value: "reports", label: "Monthly reports" },
            { value: "inventory", label: "Inventory" },
            { value: "purchases", label: "Purchases" },
            { value: "sales", label: "Sales" },
          ].map((tab) => (
            <Tabs.Trigger
              key={tab.value}
              value={tab.value}
              className={cn(
                "px-4 py-2 text-sm font-medium transition-colors",
                "text-navy/70 hover:text-navy",
                "data-[state=active]:border-b-2 data-[state=active]:border-brand-500 data-[state=active]:text-brand-600",
              )}
            >
              {tab.label}
            </Tabs.Trigger>
          ))}
        </Tabs.List>

        <Tabs.Content value="reports" className="pt-4">
          <ReportsTab />
        </Tabs.Content>
        <Tabs.Content value="inventory" className="pt-4">
          <InventoryTab />
        </Tabs.Content>
        <Tabs.Content value="purchases" className="pt-4">
          <PurchasesTab />
        </Tabs.Content>
        <Tabs.Content value="sales" className="pt-4">
          <SalesTab />
        </Tabs.Content>
      </Tabs.Root>

      {user?.role === "TENANT_ADMIN" && <SettingsCard />}
    </Card>
  );
}

// ─── Reports tab ──────────────────────────────────────────────────────────────

function ReportsTab() {
  const { toast } = useToast();
  // W-2234: stock and purchase values, and the generated files, need cost permission (the server refuses them too).
  const mayGenerate = !useNoCostRight();
  const noCost = useCostHidden();
  const { data: reports = [], isLoading } = useTobaccoReports();
  const generate = useGenerateTobaccoReport();
  // The tenant's own day (never the browser's or UTC's): Generate waits until it is known.
  const today = useTenantToday();
  const lastCompleted = today ? monthsOfTenantDay(today).previous : undefined;
  const [picked, setPicked] = React.useState<string | null>(null);
  const period = picked ?? lastCompleted ?? "";

  const handleGenerate = () => {
    if (!period) return;
    const [year, month] = period.split("-").map(Number);
    generate.mutate(
      { year, month },
      {
        onSuccess: () => toast({ title: `Report ${period} generated`, variant: "success" }),
        onError: (err: any) =>
          toast({
            title: "Failed to generate report",
            description: err?.response?.data?.message ?? "Please try again.",
            variant: "error",
          }),
      },
    );
  };

  const download = async (report: TobaccoReport, format: "csv" | "pdf") => {
    try {
      const url = await fetchTobaccoReportUrl(report.id, format);
      window.open(url, "_blank", "noopener");
    } catch {
      toast({ title: `No ${format.toUpperCase()} available`, variant: "error" });
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="mb-1 block text-xs text-navy">Month</label>
          <input
            type="month"
            value={period}
            max={lastCompleted}
            disabled={!today}
            onChange={(e) => setPicked(e.target.value)}
            className="h-9 w-36 rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>
        {mayGenerate && (
          <Button
            size="sm"
            leftIcon={<RefreshCcw className="h-4 w-4" />}
            onClick={handleGenerate}
            disabled={!today || !period}
            loading={generate.isPending}
          >
            Generate / Regenerate
          </Button>
        )}
        <p className="text-xs text-navy/70">
          Reports auto-generate on the 1st of each month for the month just ended.
        </p>
      </div>

      {isLoading ? (
        <div className="h-24 animate-pulse rounded-lg bg-surface-raised" />
      ) : reports.length === 0 ? (
        <div className="rounded-xl border border-surface-border bg-white py-10 text-center text-navy/70">
          No reports yet — generate one for a completed month above.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-surface-border">
          <table className="w-full text-sm">
            <thead className="border-b border-surface-border bg-surface-raised text-xs text-navy/70">
              <tr>
                <th className="px-4 py-3 text-left font-medium">Period</th>
                <th className="px-4 py-3 text-left font-medium">Status</th>
                <th className="px-4 py-3 text-right font-medium">Purchases</th>
                <th className="px-4 py-3 text-right font-medium">Sales</th>
                <th className="px-4 py-3 text-right font-medium">Tax</th>
                <th className="px-4 py-3 text-right font-medium">Ending stock value</th>
                <th className="px-4 py-3 text-left font-medium">Generated</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border">
              {reports.map((r) => (
                <tr key={r.id} className="transition-colors hover:bg-surface-raised/50">
                  <td className="px-4 py-3 font-mono font-semibold text-navy">
                    {monthLabel(r.periodYear, r.periodMonth)}
                  </td>
                  <td className="px-4 py-3">
                    {r.status === "GENERATED" ? (
                      <span className="inline-flex items-center gap-1.5">
                        <Badge variant="success" label="Generated" />
                        {r.generationCount > 1 && (
                          <span
                            title={`Regenerated — generation #${r.generationCount}`}
                            className="rounded-full bg-surface-raised px-1.5 py-0.5 text-[10px] font-semibold text-navy/70"
                          >
                            ×{r.generationCount}
                          </span>
                        )}
                      </span>
                    ) : (
                      <span title={r.errorMessage ?? undefined}>
                        <Badge variant="danger" label="Failed" />
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums text-navy">
                    {noCost || r.totalPurchaseValue == null ? (
                      <HiddenCost />
                    ) : (
                      fmt(Number(r.totalPurchaseValue))
                    )}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums text-navy">
                    {fmt(Number(r.totalSalesValue))}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums text-navy">
                    {fmt(Number(r.totalTaxCollected))}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums text-navy/70">
                    {noCost || r.endingStockValue == null ? (
                      <HiddenCost />
                    ) : (
                      fmt(Number(r.endingStockValue))
                    )}
                  </td>
                  <td className="px-4 py-3 text-navy/70">{fmtDate(r.generatedAt)}</td>
                  <td className="px-4 py-3">
                    {r.status === "GENERATED" && !noCost && (
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => void download(r, "csv")}
                          className="inline-flex items-center gap-1 text-xs font-medium text-brand-600 hover:underline"
                        >
                          <Download className="h-3.5 w-3.5" /> CSV
                        </button>
                        <button
                          type="button"
                          onClick={() => void download(r, "pdf")}
                          className="inline-flex items-center gap-1 text-xs font-medium text-brand-600 hover:underline"
                        >
                          <FileText className="h-3.5 w-3.5" /> PDF
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ─── Inventory tab ────────────────────────────────────────────────────────────

function InventoryTab() {
  const { data: items = [], isLoading } = useTobaccoInventory();
  const noCost = useCostHidden();
  if (isLoading) return <div className="h-24 animate-pulse rounded-lg bg-surface-raised" />;
  if (items.length === 0)
    return (
      <div className="rounded-xl border border-surface-border bg-white py-10 text-center text-navy/70">
        No products flagged as tobacco yet — flag them from the product form.
      </div>
    );
  return (
    <div className="overflow-x-auto rounded-xl border border-surface-border">
      <table className="w-full text-sm">
        <thead className="border-b border-surface-border bg-surface-raised text-xs text-navy/70">
          <tr>
            <th className="px-4 py-3 text-left font-medium">Product</th>
            <th className="px-4 py-3 text-left font-medium">SKU</th>
            <th className="px-4 py-3 text-right font-medium">Stock</th>
            <th className="px-4 py-3 text-right font-medium">Avg cost</th>
            <th className="px-4 py-3 text-right font-medium">Value</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-surface-border">
          {items.map((p) => (
            <tr key={p.id} className="transition-colors hover:bg-surface-raised/50">
              <td className="px-4 py-3 font-medium text-navy">
                <Link href={`/products/${p.id}`} className="hover:underline">
                  {p.name}
                </Link>
                {!p.isActive && <span className="ml-2 text-xs text-navy/50">(inactive)</span>}
              </td>
              <td className="px-4 py-3 font-mono text-navy/70">{p.sku ?? "—"}</td>
              {/* Stock is a PIECE count — `p.unit` is the selling-unit noun, so it must
                  not be printed next to it. */}
              <td className="px-4 py-3 text-right tabular-nums text-navy">
                {unitsLabel(p.currentStock, p.unitsPerBox, p.unit)}
              </td>
              <td className="px-4 py-3 text-right tabular-nums text-navy/70">
                {noCost ? (
                  <HiddenCost />
                ) : p.averageCost != null ? (
                  <CostPerBox averageCost={Number(p.averageCost)} unitsPerBox={p.unitsPerBox} />
                ) : (
                  "—"
                )}
              </td>
              <td className="px-4 py-3 text-right tabular-nums text-navy">
                {noCost ? <HiddenCost /> : p.totalValue != null ? fmt(p.totalValue) : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─── Purchases / Sales tabs ───────────────────────────────────────────────────

function useRangeState() {
  const [from, setFrom] = React.useState("");
  const [to, setTo] = React.useState("");
  const [seeded, setSeeded] = React.useState(false);
  // SA-964 §4: the range is the TENANT's year-to-date, seeded when the zone resolves (nothing is queried before).
  useOnTenantToday((day) => {
    setFrom((cur) => cur || `${day.slice(0, 4)}-01-01`);
    setTo((cur) => cur || day);
    setSeeded(true);
  });
  // A disabled query reports isLoading false, so while the range is unset (the zone is loading or failed) the tab
  // would fall through to its "No ... in this range." text. `wait` names that state so the tab shows it instead. Once the
  // zone has seeded the range, a cleared From or To is "choose": the query is off, so the empty text would claim a result.
  const zoneQ = useTenantTimeZoneQuery();
  const wait: "loading" | "failed" | "choose" | null =
    from && to ? null : zoneQ.isError ? "failed" : !zoneQ.zone || !seeded ? "loading" : "choose";
  return { from, to, setFrom, setTo, wait, retry: zoneQ.retry };
}

function RangeWait({ wait, retry }: { wait: "loading" | "failed" | "choose"; retry: () => void }) {
  if (wait === "choose")
    return (
      <div
        role="status"
        data-testid="range-choose"
        className="rounded-xl border border-surface-border bg-white px-4 py-6 text-sm text-navy/70"
      >
        Choose both dates.
      </div>
    );
  if (wait === "loading")
    return (
      <div
        data-testid="range-loading"
        className="h-24 animate-pulse rounded-lg bg-surface-raised"
      />
    );
  return (
    <div
      role="status"
      data-testid="range-zone-failed"
      className="flex items-center justify-between gap-3 rounded-xl border border-surface-border bg-white px-4 py-6 text-sm text-navy/70"
    >
      <span>
        We couldn&apos;t load your business&apos;s time zone, so there is no date range yet.
      </span>
      <Button type="button" variant="secondary" size="sm" onClick={retry}>
        Retry
      </Button>
    </div>
  );
}

function RangePicker(props: ReturnType<typeof useRangeState>) {
  return (
    <div className="mb-3 flex items-center gap-2">
      <input
        type="date"
        value={props.from}
        onChange={(e) => props.setFrom(e.target.value)}
        className="h-9 w-36 rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
      />
      <span className="text-sm text-navy/70">to</span>
      <input
        type="date"
        value={props.to}
        onChange={(e) => props.setTo(e.target.value)}
        className="h-9 w-36 rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
      />
    </div>
  );
}

function PurchasesTab() {
  const range = useRangeState();
  const noCost = useCostHidden();
  const { data: purchases = [], isLoading } = useTobaccoPurchases(
    { from: range.from, to: range.to },
    { enabled: !!range.from && !!range.to },
  );
  return (
    <div>
      <RangePicker {...range} />
      {range.wait ? (
        <RangeWait wait={range.wait} retry={range.retry} />
      ) : isLoading ? (
        <div className="h-24 animate-pulse rounded-lg bg-surface-raised" />
      ) : purchases.length === 0 ? (
        <div className="rounded-xl border border-surface-border bg-white py-10 text-center text-navy/70">
          No tobacco purchases in this range.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-surface-border">
          <table className="w-full text-sm">
            <thead className="border-b border-surface-border bg-surface-raised text-xs text-navy/70">
              <tr>
                <th className="px-4 py-3 text-left font-medium">Date</th>
                <th className="px-4 py-3 text-left font-medium">Product</th>
                <th className="px-4 py-3 text-left font-medium">Supplier</th>
                <th className="px-4 py-3 text-left font-medium">License #</th>
                <th className="px-4 py-3 text-left font-medium">Reference</th>
                <th className="px-4 py-3 text-right font-medium">Qty</th>
                <th className="px-4 py-3 text-right font-medium">Unit cost</th>
                <th className="px-4 py-3 text-right font-medium">Value</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border">
              {purchases.map((p) => (
                <tr key={p.id} className="transition-colors hover:bg-surface-raised/50">
                  <td className="px-4 py-3 text-navy/70">
                    {dayStampZone(p.date) ? fmtCalendarDate(p.date) : fmtDate(p.date)}
                  </td>
                  <td className="px-4 py-3 font-medium text-navy">{p.product?.name}</td>
                  <td className="px-4 py-3 text-navy">{p.supplier?.name ?? "—"}</td>
                  <td className="px-4 py-3 font-mono text-xs text-navy/70">
                    {p.supplier?.tobaccoLicenseNo ?? "—"}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-navy/70">{p.reference ?? "—"}</td>
                  <td className="px-4 py-3 text-right tabular-nums text-navy">{p.quantity}</td>
                  <td className="px-4 py-3 text-right tabular-nums text-navy/70">
                    {noCost ? <HiddenCost /> : p.unitCost != null ? fmt(p.unitCost) : "—"}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums font-medium text-navy">
                    {noCost || p.value == null ? <HiddenCost /> : fmt(p.value)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function SalesTab() {
  const range = useRangeState();
  const zone = useTenantTimeZone();
  const { data: sales = [], isLoading } = useTobaccoSales(
    { from: range.from, to: range.to },
    { enabled: !!range.from && !!range.to },
  );
  return (
    <div>
      <RangePicker {...range} />
      {range.wait ? (
        <RangeWait wait={range.wait} retry={range.retry} />
      ) : isLoading ? (
        <div className="h-24 animate-pulse rounded-lg bg-surface-raised" />
      ) : sales.length === 0 ? (
        <div className="rounded-xl border border-surface-border bg-white py-10 text-center text-navy/70">
          No tobacco sales in this range.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-surface-border">
          <table className="w-full text-sm">
            <thead className="border-b border-surface-border bg-surface-raised text-xs text-navy/70">
              <tr>
                <th className="px-4 py-3 text-left font-medium">Date</th>
                <th className="px-4 py-3 text-left font-medium">Invoice</th>
                <th className="px-4 py-3 text-left font-medium">Customer</th>
                <th className="px-4 py-3 text-left font-medium">License #</th>
                <th className="px-4 py-3 text-left font-medium">Product</th>
                <th className="px-4 py-3 text-right font-medium">Qty</th>
                <th className="px-4 py-3 text-right font-medium">Subtotal</th>
                <th className="px-4 py-3 text-right font-medium">Tax</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border">
              {sales.map((s) => {
                // B330: good through the END of the printed day in the business's zone.
                const licenseExpired =
                  s.customer?.tobaccoLicenseExpiry != null &&
                  isLicenceExpired(s.customer.tobaccoLicenseExpiry, new Date(), zone);
                const noLicense = !s.customer?.hasTobaccoLicense;
                return (
                  <tr key={s.id} className="transition-colors hover:bg-surface-raised/50">
                    <td className="px-4 py-3 text-navy/70">{fmtCalendarDate(s.date)}</td>
                    <td className="px-4 py-3">
                      <Link
                        href={`/invoices/${s.invoiceId}`}
                        className="font-mono text-xs font-semibold text-brand-600 hover:underline"
                      >
                        {s.invoiceNumber}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-navy">{s.customer?.businessName}</td>
                    <td className="px-4 py-3 font-mono text-xs">
                      {noLicense || licenseExpired ? (
                        <span
                          title={
                            noLicense
                              ? "Customer has no tobacco license on file"
                              : "Customer's tobacco license is expired"
                          }
                          className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800"
                        >
                          {noLicense ? "No license" : "Expired"}
                        </span>
                      ) : (
                        <span className="text-navy/70">
                          {s.customer.tobaccoLicenseLast4
                            ? `ending ${s.customer.tobaccoLicenseLast4}`
                            : "On file"}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-navy">{s.product?.name}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-navy">{s.qty}</td>
                    <td className="px-4 py-3 text-right tabular-nums font-medium text-navy">
                      {fmt(s.subtotal)}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-navy/70">{fmt(s.tax)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ─── Settings (TENANT_ADMIN) ──────────────────────────────────────────────────

function SettingsCard() {
  const { toast } = useToast();
  const { data: settings } = useTobaccoSettings();
  const update = useUpdateTobaccoSettings();

  return (
    <Card title="Tobacco settings">
      <label className="flex items-start gap-3">
        <input
          type="checkbox"
          checked={settings?.excludeFromMainAnalytics ?? false}
          disabled={update.isPending || !settings}
          onChange={(e) =>
            update.mutate(e.target.checked, {
              onSuccess: (s) =>
                toast({
                  title: s.excludeFromMainAnalytics
                    ? "Tobacco excluded from main analytics"
                    : "Tobacco included in main analytics",
                  variant: "success",
                }),
              onError: () => toast({ title: "Failed to update setting", variant: "error" }),
            })
          }
          className="mt-0.5 h-4 w-4 rounded border-surface-border accent-brand-500"
        />
        <span>
          <span className="block text-sm font-medium text-navy">
            Exclude tobacco from main analytics
          </span>
          <span className="block text-xs text-navy/70">
            Presentation only: revenue, top products/customers, margins, AOV, and inventory
            analytics stop counting tobacco items (they always remain here and in bookkeeping / P&L,
            which reflect real financials).
          </span>
        </span>
      </label>
    </Card>
  );
}
