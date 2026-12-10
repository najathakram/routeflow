"use client";

import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, FileText, Layers, Loader2, Package, Receipt, ShieldCheck } from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Badge, Button, Card, useToast } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import { fmt } from "@/lib/formatting";
import { monthsOfTenantDay } from "@/lib/calendar-date";
import { useTenantToday } from "@/lib/tenant-timezone";
import {
  useTrackedCategory,
  useTrackedSubcategories,
  useRegulatedFilings,
  usePrepareFiling,
  useRegulatedLedger,
  fetchRegulatedFilingUrl,
} from "@/lib/api/tracked-categories";
import { useTenantAddons, TOBACCO_ADDON } from "@/lib/api/tobacco";
import { lastCompletedPeriod, taxRuleLabel, treatmentLabel } from "@/lib/regulated-format";
import { RegulatedFilingsTable } from "@/components/RegulatedFilingsTable";
import { RegulatedReportPanel } from "@/components/RegulatedReportPanel";
import { LockedPage } from "@/app/(dashboard)/_components/gates/PlanGates";
import { CompliancePackPanel } from "./_components/CompliancePackPanel";

export default function RegulatedSectionPage() {
  const params = useParams();
  const categoryId = params.categoryId as string;
  const { setTitle } = usePageTitle();
  const { toast } = useToast();

  const category = useTrackedCategory(categoryId);
  const { data: subs = [] } = useTrackedSubcategories(categoryId);

  // Compliance-pack gate: ledger/filings/reports are gated on the tobacco_dealer
  // addon (bridged to REGULATED_ITEMS). Free structure (header, categories,
  // regulated-products KPI) always renders; the gated hooks pass `enabled` so an
  // unentitled tenant fires ZERO gated requests.
  const { data: addonsData, isLoading: addonsLoading } = useTenantAddons();
  const packEnabled = addonsData?.addons?.includes(TOBACCO_ADDON) ?? false;

  const { data: filings = [] } = useRegulatedFilings(categoryId, { enabled: packEnabled });
  const prepare = usePrepareFiling();

  React.useEffect(() => {
    setTitle(category.data?.name ?? "Regulated type");
  }, [setTitle, category.data?.name]);

  // Year-to-date ledger (net sales + tax by month) for this section. `to` is
  // left unbounded so today's sales are included — the endpoint treats `to` as an
  // inclusive date, which would otherwise clip the current day. Amounts arrive as numbers.
  // The month is the tenant's own (never the browser's or UTC's); the ledger waits for it.
  const today = useTenantToday();
  const monthKey = today ? monthsOfTenantDay(today).current : "";
  const year = monthKey.slice(0, 4);
  const currentMonth = monthKey ? Number(monthKey.slice(5)) : 0; // 1-12, 0 until known
  const from = `${year}-01-01`;
  const ledger = useRegulatedLedger(
    { category: categoryId, from },
    { enabled: packEnabled && !!monthKey },
  );

  // Read the query's own array reference (stable across renders) so the memo
  // below doesn't recompute every render on a fresh `?? []`.
  const ledgerRows = ledger.data?.rows;
  const thisMonth = ledgerRows?.find((r) => r.periodBucket === monthKey);

  const chartData = React.useMemo(() => {
    const byMonth = new Map((ledgerRows ?? []).map((r) => [r.periodBucket, r]));
    const out: { month: string; netSales: number; categoryTax: number }[] = [];
    for (let m = 1; m <= currentMonth; m++) {
      const key = `${year}-${String(m).padStart(2, "0")}`;
      const r = byMonth.get(key);
      out.push({ month: key, netSales: r?.netSales ?? 0, categoryTax: r?.categoryTax ?? 0 });
    }
    return out;
  }, [ledgerRows, year, currentMonth]);

  const activeSubs = subs.filter((s) => s.active);

  const [preparing, setPreparing] = React.useState(false);
  const handlePrepare = () => {
    const c = category.data;
    if (!c || !today) return; // the business day is the clock; never the browser's or UTC's
    const { year: py, index } = lastCompletedPeriod(c.reportCadence, today);
    setPreparing(true);
    prepare.mutate(
      { trackedCategoryId: c.id, cadence: c.reportCadence, year: py, index },
      {
        onSuccess: async (filing) => {
          // B297 PR5: a locked period is never regenerated; the stored filing comes back unchanged.
          toast({
            title:
              filing.status === "LOCKED"
                ? `Filing ${filing.periodKey} is locked (not regenerated)`
                : `Filing prepared · ${filing.periodKey}`,
            variant: "success",
          });
          try {
            const url = await fetchRegulatedFilingUrl(filing.id, "csv");
            window.open(url, "_blank", "noopener");
          } catch {
            /* saved; the CSV link in the filings table still works */
          }
        },
        onError: () => toast({ title: "Failed to prepare filing", variant: "error" }),
        onSettled: () => setPreparing(false),
      },
    );
  };

  if (category.isLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="h-6 w-6 animate-spin text-navy/50" />
      </div>
    );
  }

  if (!category.data) {
    return (
      <div className="space-y-4 p-6">
        <Link
          href="/compliance"
          className="inline-flex items-center gap-1 text-sm font-medium text-brand-600 hover:underline"
        >
          <ArrowLeft className="h-4 w-4" /> Regulated items
        </Link>
        <div className="rounded-xl border border-dashed border-surface-border bg-surface-raised/40 py-16 text-center text-sm text-navy/70">
          This regulated type wasn&apos;t found. It may have been removed.
        </div>
      </div>
    );
  }

  const c = category.data;

  return (
    <div className="space-y-5 p-6">
      <div>
        <Link
          href="/compliance"
          className="inline-flex items-center gap-1 text-xs font-medium text-brand-600 hover:underline"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Regulated items
        </Link>
        <div className="mt-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-brand-600" />
            <h2 className="text-2xl font-bold text-navy">{c.name}</h2>
            {c.requiresLicense && <Badge variant="warning" label="License" />}
            {!c.active && <Badge variant="neutral" label="Off" />}
          </div>
          <p className="mt-1 text-sm text-navy/70">
            {taxRuleLabel(c)} · {treatmentLabel(c.invoiceTreatment)} ·{" "}
            {c.reportCadence.toLowerCase()} filings
          </p>
        </div>
      </div>

      {/* KPI cards — Net Sales/Tax/Filings are compliance-pack (gated); Regulated
          Products is free structure and always renders. */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {packEnabled && (
          <>
            <Card>
              <div className="flex items-center gap-2 text-xs text-navy/70">
                <Receipt className="h-4 w-4" /> Net Sales (this month)
              </div>
              <p className="mt-1 text-2xl font-bold text-navy">
                {!monthKey ? "—" : ledger.isLoading ? "…" : fmt(thisMonth?.netSales ?? 0)}
              </p>
            </Card>
            <Card>
              <div className="flex items-center gap-2 text-xs text-navy/70">
                <Receipt className="h-4 w-4" /> Tax (this month)
              </div>
              <p className="mt-1 text-2xl font-bold text-navy">
                {!monthKey ? "—" : ledger.isLoading ? "…" : fmt(thisMonth?.categoryTax ?? 0)}
              </p>
              <p className="mt-0.5 text-[11px] text-navy/50">
                Snapshot pending the tax engine · net sales are live
              </p>
            </Card>
          </>
        )}
        <Link
          href={`/products?section=${categoryId}`}
          title="View these products"
          className="block rounded-lg transition-shadow hover:ring-2 hover:ring-brand-200"
        >
          <Card>
            <div className="flex items-center gap-2 text-xs text-navy/70">
              <Package className="h-4 w-4" /> Regulated Products
            </div>
            <p className="mt-1 text-2xl font-bold text-navy">{c.productCount}</p>
          </Card>
        </Link>
        {packEnabled && (
          <Card>
            <div className="flex items-center gap-2 text-xs text-navy/70">
              <FileText className="h-4 w-4" /> Filings
            </div>
            <p className="mt-1 text-2xl font-bold text-navy">{filings.length}</p>
          </Card>
        )}
      </div>

      {packEnabled && (
        /* Monthly trend */
        <Card title={`Monthly Net Sales vs Tax (${year || "—"})`}>
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={chartData} margin={{ top: 4, right: 4, left: -16, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
              <XAxis
                dataKey="month"
                tick={{ fontSize: 10, fill: "#1B3A5C99" }}
                tickLine={false}
                axisLine={false}
                tickFormatter={(m: string) => m.slice(5)}
              />
              <YAxis tick={{ fontSize: 10, fill: "#1B3A5C99" }} tickLine={false} axisLine={false} />
              <Tooltip
                contentStyle={{ borderRadius: 8, border: "1px solid #e2e8f0", fontSize: 12 }}
                formatter={
                  ((v: number, name: string) => [
                    fmt(v),
                    name === "netSales" ? "Net sales" : "Tax",
                  ]) as any
                }
              />
              <Legend
                formatter={(v: string) => (v === "netSales" ? "Net sales" : "Tax collected")}
                wrapperStyle={{ fontSize: 11 }}
              />
              <Bar dataKey="netSales" fill="#3b82f6" radius={[3, 3, 0, 0]} />
              <Bar dataKey="categoryTax" fill="#10b981" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </Card>
      )}

      {/* Subcategories (read-only; manage in Settings) — free structure */}
      <Card title="Categories">
        <div className="mb-2 flex items-center justify-between">
          <p className="text-xs text-navy/60">Classification tags within this type.</p>
          <Link
            href="/settings?tab=regulated"
            className="text-xs font-medium text-brand-600 hover:underline"
          >
            Manage in Settings →
          </Link>
        </div>
        {activeSubs.length === 0 ? (
          <p className="rounded-lg border border-dashed border-surface-border bg-surface-raised/40 px-4 py-6 text-center text-sm text-navy/60">
            No categories yet.
          </p>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {activeSubs.map((s) => (
              <li
                key={s.id}
                className="inline-flex items-center gap-2 rounded-lg border border-surface-border bg-white px-3 py-1.5 text-sm text-navy"
              >
                <Layers className="h-3.5 w-3.5 text-brand-600" />
                {s.name}
                <span className="text-[11px] text-navy/50">
                  {s.productCount} {s.productCount === 1 ? "product" : "products"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* Compliance pack: ledger/reports/filings, gated on the tobacco_dealer addon */}
      {packEnabled ? (
        <>
          {c.isTobaccoCategory && <CompliancePackPanel categoryId={c.id} />}

          {/* Reports — arbitrary date-range preview + CSV, separate from the filings archive below */}
          <RegulatedReportPanel
            categoryId={categoryId}
            categoryName={c.name}
            categoryDefaultTemplate={c.reportTemplate}
            reportColumnPrefs={c.reportColumnPrefs}
          />

          {/* Filings */}
          <Card title="Filings">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-xs text-navy/60">
                Filings for closed periods are prepared automatically overnight.
              </p>
              <Button
                variant="secondary"
                size="sm"
                leftIcon={
                  preparing ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <FileText className="h-4 w-4" />
                  )
                }
                onClick={handlePrepare}
                disabled={preparing || !today}
              >
                Prepare last period
              </Button>
            </div>
            <RegulatedFilingsTable filings={filings} />
          </Card>
        </>
      ) : (
        !addonsLoading && (
          <LockedPage
            gate={{
              code: "PLAN_GATE",
              message: "Compliance ledgers, reports and filings aren't enabled for this workspace.",
            }}
            title="Regulated compliance pack"
          >
            {/* Ghost child: LockedPage overlays its upsell card with `absolute
                inset-0`, so the layer needs a sized child or it collapses to
                zero height and covers the card above (same as the sales-agents
                and commissions gates). */}
            <Card className="h-64" />
          </LockedPage>
        )
      )}
    </div>
  );
}
