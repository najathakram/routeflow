"use client";

import * as React from "react";
import {
  Bot,
  Key,
  Eye,
  EyeOff,
  CheckCircle2,
  AlertCircle,
  Save,
  RefreshCw,
  Info,
  Zap,
} from "lucide-react";
import { DEFAULT_MONTHLY_AI_CAP_USD } from "@routeflow/types";
import { superAdminClient } from "@/lib/admin-api";
import { DisabledHint } from "../../_components/DisabledHint";
import { AiUsageByBusinessCard } from "./AiUsageByBusinessCard";
import { MobileAppLinksCard } from "./MobileAppLinksCard";

// ─── Types ────────────────────────────────────────────────────────────────────

interface AiConfig {
  configured: boolean;
  source: "database" | "environment" | "none";
  keyPreview: string | null;
  model: string;
  /** SA-1035: the model supplier-bill scanning runs on. */
  scanModel: string;
  maxTokens: number;
  /** SA-1102: the most one business can spend a month on RouteFlow's key, in USD. 0 turns AI off on it. */
  monthlyCapUsd: number;
  verifiedAt: string | null;
  availableModels: { id: string; label: string }[];
}

interface AiUsage {
  days: number;
  ocrScans: number;
  forecastRuns: number;
  insightRuns: number;
  tokensIn: number;
  tokensOut: number;
  estSpendUsd: number;
  errorRate: number;
  totalCalls: number;
}

const compact = (n: number) => new Intl.NumberFormat("en-US", { notation: "compact" }).format(n);

function timeAgo(iso: string): string {
  const secs = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (secs < 60) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hr ago`;
  const days = Math.round(hrs / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function StatusBadge({ configured, source }: { configured: boolean; source: string }) {
  if (!configured) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-red-950/60 px-2.5 py-1 text-xs font-medium text-red-400">
        <AlertCircle className="h-3.5 w-3.5" />
        Not configured
      </span>
    );
  }
  if (source === "environment") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-950/60 px-2.5 py-1 text-xs font-medium text-amber-400">
        <Info className="h-3.5 w-3.5" />
        From env variable
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-950/60 px-2.5 py-1 text-xs font-medium text-emerald-400">
      <CheckCircle2 className="h-3.5 w-3.5" />
      Configured
    </span>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

/** A model dropdown that lists the API's labelled models and keeps a stored older id selectable, marked "(older model)". */
function ModelSelect({
  label,
  hint,
  value,
  onChange,
  models,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (id: string) => void;
  models: { id: string; label: string }[];
}) {
  const id = React.useId();
  const older = value !== "" && !models.some((m) => m.id === value);
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-slate-200">
        {label}
      </label>
      <select
        id={id}
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-200 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
      >
        {older && <option value={value}>{value} (older model)</option>}
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
      <p className="text-xs text-slate-400">{hint}</p>
    </div>
  );
}

export default function AdminSettingsPage() {
  const [config, setConfig] = React.useState<AiConfig | null>(null);
  const [usage, setUsage] = React.useState<AiUsage | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [testResult, setTestResult] = React.useState<{ ok: boolean; error?: string } | null>(null);

  // Form state
  const [apiKey, setApiKey] = React.useState("");
  const [showKey, setShowKey] = React.useState(false);
  const [model, setModel] = React.useState("");
  const [scanModel, setScanModel] = React.useState("");
  const [maxTokens, setMaxTokens] = React.useState(4096);
  const [monthlyCapUsd, setMonthlyCapUsd] = React.useState<number>(DEFAULT_MONTHLY_AI_CAP_USD);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const [cfg, use] = await Promise.all([
        superAdminClient.get<AiConfig>("/platform-admin/ai-config"),
        superAdminClient.get<AiUsage>("/platform-admin/ai-config/usage?days=30").catch(() => null),
      ]);
      setConfig(cfg.data);
      setModel(cfg.data.model);
      setScanModel(cfg.data.scanModel);
      setMaxTokens(cfg.data.maxTokens);
      setMonthlyCapUsd(cfg.data.monthlyCapUsd ?? DEFAULT_MONTHLY_AI_CAP_USD);
      if (use) setUsage(use.data);
    } catch {
      // handled by showing error state
    } finally {
      setLoading(false);
    }
  }, []);

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const { data } = await superAdminClient.post<{
        ok: boolean;
        verifiedAt?: string;
        error?: string;
      }>("/platform-admin/ai-config/test");
      setTestResult(data);
      // Update verifiedAt in place — refetching here would flip the page-level
      // loading flag and flash a full-page spinner.
      if (data.ok && data.verifiedAt) {
        setConfig((c) => (c ? { ...c, verifiedAt: data.verifiedAt! } : c));
      }
    } catch (err: any) {
      setTestResult({ ok: false, error: err?.response?.data?.message ?? "Test failed" });
    } finally {
      setTesting(false);
    }
  };

  React.useEffect(() => {
    load();
  }, [load]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    setSaveSuccess(false);

    try {
      const body: Record<string, unknown> = { maxTokens };
      // Only a CHANGED model is sent: the API accepts list ids only, so re-sending an untouched older stored id
      // would be refused.
      if (config && model !== config.model) body.model = model;
      if (config && scanModel !== config.scanModel) body.scanModel = scanModel;
      if (config && monthlyCapUsd !== (config.monthlyCapUsd ?? DEFAULT_MONTHLY_AI_CAP_USD))
        body.monthlyCapUsd = monthlyCapUsd;
      // Only send apiKey if the field has been touched (not empty placeholder)
      if (apiKey !== "") {
        body.apiKey = apiKey;
      }
      const { data } = await superAdminClient.patch<AiConfig>("/platform-admin/ai-config", body);
      setConfig(data);
      setModel(data.model);
      setScanModel(data.scanModel);
      setMonthlyCapUsd(data.monthlyCapUsd ?? DEFAULT_MONTHLY_AI_CAP_USD);
      setApiKey(""); // clear after save
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 3000);
    } catch (err: any) {
      setSaveError(err?.response?.data?.message ?? "Failed to save settings");
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    if (
      !confirm(
        "Remove the stored API key? The system will fall back to the ANTHROPIC_API_KEY environment variable.",
      )
    )
      return;
    setSaving(true);
    try {
      const { data } = await superAdminClient.patch<AiConfig>("/platform-admin/ai-config", {
        apiKey: "",
      });
      setConfig(data);
      setApiKey("");
    } catch (err: any) {
      setSaveError(err?.response?.data?.message ?? "Failed to clear key");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-full bg-slate-950 px-6 py-8">
      <div className="mx-auto max-w-5xl">
        {/* Header */}
        <div className="mb-8 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600/20 ring-1 ring-indigo-500/30">
            <Bot className="h-5 w-5 text-indigo-400" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-white">AI settings</h1>
            <p className="text-sm text-slate-400">
              Platform-wide Claude AI configuration — applies to all tenants by default
            </p>
          </div>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-20">
            <RefreshCw className="h-6 w-6 animate-spin text-slate-400" />
          </div>
        ) : (
          <div className="grid items-start gap-6 lg:grid-cols-[1.6fr_1fr]">
            <form method="post" onSubmit={handleSave} className="flex flex-col gap-6">
              {/* Status card */}
              <div className="rounded-xl border border-slate-700/50 bg-slate-900 p-5">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-slate-200">API Key Status</p>
                    {config?.keyPreview && (
                      <p className="mt-0.5 font-mono text-xs text-slate-400">{config.keyPreview}</p>
                    )}
                  </div>
                  <StatusBadge
                    configured={config?.configured ?? false}
                    source={config?.source ?? "none"}
                  />
                </div>
                {config?.source === "environment" && (
                  <p className="mt-3 rounded-lg bg-amber-950/30 px-3 py-2 text-xs text-amber-400">
                    Key is sourced from the <code className="font-mono">ANTHROPIC_API_KEY</code>{" "}
                    environment variable. Enter a key below to override it in the database instead.
                  </p>
                )}
              </div>

              {/* API Key */}
              <div className="rounded-xl border border-slate-700/50 bg-slate-900 p-5">
                <div className="mb-4 flex items-center gap-2">
                  <Key className="h-4 w-4 text-slate-400" />
                  <h2 className="text-sm font-semibold text-slate-200">Anthropic API Key</h2>
                </div>

                <div className="relative">
                  <input
                    aria-label="Anthropic API Key"
                    type={showKey ? "text" : "password"}
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={
                      config?.configured ? "Enter new key to replace current" : "sk-ant-api03-..."
                    }
                    autoComplete="off"
                    spellCheck={false}
                    className="w-full rounded-lg border border-slate-700 bg-slate-800 px-3 py-2.5 pr-10 font-mono text-sm text-slate-200 placeholder:text-slate-600 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  />
                  <button
                    type="button"
                    aria-label={showKey ? "Hide API key" : "Show API key"}
                    onClick={() => setShowKey((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-300"
                  >
                    {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                <p className="mt-2 text-xs text-slate-400">
                  Leave blank to keep the current key. The key is stored securely and only a preview
                  is shown.
                </p>
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={handleTest}
                    disabled={testing || !config?.configured}
                    aria-describedby={!config?.configured ? "test-connection-hint" : undefined}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-600 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                  >
                    <Zap className="h-3.5 w-3.5" />
                    {testing ? "Testing…" : "Test connection"}
                  </button>
                  <DisabledHint id="test-connection-hint" show={!config?.configured}>
                    Save an API key first to enable the connection test.
                  </DisabledHint>
                  {config?.source === "database" && (
                    <button
                      type="button"
                      onClick={handleClearKey}
                      className="text-xs text-red-500 hover:text-red-400"
                    >
                      Remove stored key
                    </button>
                  )}
                  {testResult ? (
                    <span
                      className={`text-xs ${testResult.ok ? "text-emerald-400" : "text-red-400"}`}
                    >
                      {testResult.ok ? "Connection OK" : (testResult.error ?? "Failed")}
                    </span>
                  ) : (
                    config?.verifiedAt && (
                      <span className="text-xs text-emerald-400">
                        Verified {timeAgo(config.verifiedAt)}
                      </span>
                    )
                  )}
                </div>
              </div>

              {/* Model selection: one select per job (SA-1035). A stored older id stays visible, marked, never switched. */}
              <div className="rounded-xl border border-slate-700/50 bg-slate-900 p-5">
                <h2 className="mb-4 text-sm font-semibold text-slate-200">Models</h2>
                <div className="grid gap-4 sm:grid-cols-2">
                  <ModelSelect
                    label="AI model"
                    hint="Route analysis and the connection test."
                    value={model}
                    onChange={setModel}
                    models={config?.availableModels ?? []}
                  />
                  <ModelSelect
                    label="Supplier bill scanning"
                    hint="Reads supplier invoices. Haiku 5.5 is the fast, low-cost default."
                    value={scanModel}
                    onChange={setScanModel}
                    models={config?.availableModels ?? []}
                  />
                </div>
                <p className="mt-3 text-xs text-slate-400">
                  Tenants can override this with their own model selection if the feature is
                  enabled.
                </p>
              </div>

              {/* Max tokens */}
              <div className="rounded-xl border border-slate-700/50 bg-slate-900 p-5">
                <h2 className="mb-4 text-sm font-semibold text-slate-200">Max Output Tokens</h2>
                <div className="flex items-center gap-4">
                  <input
                    aria-label="Max Output Tokens"
                    type="number"
                    value={maxTokens}
                    onChange={(e) => setMaxTokens(Number(e.target.value))}
                    min={256}
                    max={32768}
                    step={256}
                    className="w-40 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-200 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  />
                  <span className="text-sm text-slate-400">tokens (256 – 32,768)</span>
                </div>
                <p className="mt-2 text-xs text-slate-400">
                  Maximum number of tokens Claude will generate per response. 4,096 is a sensible
                  default.
                </p>
              </div>

              {/* SA-1102: the monthly allowance on RouteFlow's key */}
              <div className="rounded-xl border border-slate-700/50 bg-slate-900 p-5">
                <h2 className="mb-4 text-sm font-semibold text-slate-200">
                  Monthly AI allowance per business
                </h2>
                <div className="flex items-center gap-4">
                  <span className="text-sm text-slate-400">$</span>
                  <input
                    aria-label="Monthly AI allowance per business (USD)"
                    type="number"
                    value={monthlyCapUsd}
                    onChange={(e) => setMonthlyCapUsd(Number(e.target.value))}
                    min={0}
                    step={1}
                    className="w-32 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-200 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  />
                  <span className="text-sm text-slate-400">a month</span>
                </div>
                <p className="mt-2 text-xs text-slate-400">
                  The most one business can spend each month on RouteFlow&apos;s Claude key. A
                  business can carry its own limit. Set 0 here to turn AI off on RouteFlow&apos;s
                  key for every business, whatever its own limit. Scans on a business&apos;s own key
                  are not blocked.
                </p>
              </div>

              {/* Feedback + Save */}
              {saveError && (
                <div className="flex items-center gap-2 rounded-lg bg-red-950/40 px-4 py-3 text-sm text-red-400">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  {saveError}
                </div>
              )}
              {saveSuccess && (
                <div className="flex items-center gap-2 rounded-lg bg-emerald-950/40 px-4 py-3 text-sm text-emerald-400">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  Settings saved successfully
                </div>
              )}

              <button
                type="submit"
                disabled={saving}
                className="flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-6 py-3 text-sm font-semibold text-white shadow transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving ? (
                  <RefreshCw className="h-4 w-4 animate-spin" />
                ) : (
                  <Save className="h-4 w-4" />
                )}
                {saving ? "Saving…" : "Save AI Settings"}
              </button>
            </form>

            {/* Usage panel */}
            <aside className="flex flex-col gap-6">
              <div className="rounded-xl border border-slate-700/50 bg-slate-900 p-5">
                <div className="mb-4 flex items-center gap-2">
                  <Bot className="h-4 w-4 text-slate-400" />
                  <h2 className="text-sm font-semibold text-slate-200">Usage · 30 days</h2>
                </div>
                {usage && usage.totalCalls > 0 ? (
                  <dl className="flex flex-col gap-2.5 text-sm">
                    <div className="flex items-center justify-between">
                      <dt className="text-slate-400">OCR bill scans</dt>
                      <dd className="font-mono text-slate-200">
                        {usage.ocrScans.toLocaleString()}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between">
                      <dt className="text-slate-400">Forecast runs</dt>
                      <dd className="font-mono text-slate-200">
                        {usage.forecastRuns.toLocaleString()}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between">
                      <dt className="text-slate-400">Route insights</dt>
                      <dd className="font-mono text-slate-200">
                        {(usage.insightRuns ?? 0).toLocaleString()}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between">
                      <dt className="text-slate-400">Tokens in / out</dt>
                      <dd className="font-mono text-slate-200">
                        {compact(usage.tokensIn)} / {compact(usage.tokensOut)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between">
                      <dt className="text-slate-400">Est. spend</dt>
                      <dd className="font-mono text-slate-200">${usage.estSpendUsd.toFixed(2)}</dd>
                    </div>
                    <div className="flex items-center justify-between">
                      <dt className="text-slate-400">Error rate</dt>
                      <dd
                        className={`font-mono ${usage.errorRate > 2 ? "text-red-400" : "text-emerald-400"}`}
                      >
                        {usage.errorRate}%
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <div className="py-6 text-center">
                    <p className="text-sm text-slate-400">No AI usage recorded yet.</p>
                    <p className="mt-1 text-xs text-slate-400">
                      Usage accrues as OCR scanning and forecasting run.
                    </p>
                  </div>
                )}
              </div>
            </aside>
          </div>
        )}

        <AiUsageByBusinessCard />
        <MobileAppLinksCard />
      </div>
    </div>
  );
}
