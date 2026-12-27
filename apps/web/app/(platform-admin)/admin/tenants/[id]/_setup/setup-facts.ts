import { planLabel } from "../../../../_components/AdminBadge";
import { keptPriceNotUsed } from "../_components/set-aside";
import { buildRows } from "./feature-rows";
import type { SetupFacts, SetupSnapshot, SetupTenant } from "./types";

const DAY_MS = 86_400_000;

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Money as the server sent it, with cents. Formatting only: no arithmetic on the figure. */
export function formatUsd(value: number): string {
  return usd.format(value);
}

/** "Jan 15, 2027". */
export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/** Ends inside the server's ending-soon window (it sends the number of days; the web holds no constant of its own). */
function endsThisWeek(
  expiresAt: string | null | undefined,
  now: Date,
  days: number | null,
): boolean {
  // the server did not say how long "soon" is: print no "ends this week" rather than guess a number
  if (!expiresAt || days === null) return false;
  const end = Date.parse(expiresAt);
  if (Number.isNaN(end)) return false;
  const wait = end - now.getTime();
  return wait >= 0 && wait <= days * DAY_MS;
}

/** What Setup shows, read off the server's rows. Every figure is a server answer printed as is. */
export function buildFacts(
  snapshot: SetupSnapshot,
  tenant: Pick<SetupTenant, "planKey" | "trialEndsAt">,
  now: Date,
): SetupFacts {
  const { pricing, effective, registry, template } = snapshot;
  const defs = new Map(registry.map((r) => [r.key, r]));
  // Features shows plain on/off choices: no allowance rows, no internal rows, no release flags.
  const rows = effective.filter((row) => {
    const def = defs.get(row.key);
    return !!def && def.kind === "boolean" && !def.internal && def.purpose !== "release";
  });
  const label = (key: string) => defs.get(key)?.label ?? "A feature";

  const overridden = rows.filter(
    (r) => r.source === "OVERRIDE_GRANT" || r.source === "OVERRIDE_DENY",
  );
  // A free extra (served by an add-on that is not charged) counts as an exception too.
  const freeExtras = rows.filter(
    (r) => r.source === "ADDON_SKU" && r.serving && !r.billing.charged,
  );
  const exceptions = [...overridden, ...freeExtras];

  // the count beside Features and the All/On chips are the same rows
  const listed = buildRows(snapshot).filter((r) => !r.fold);

  const planName = pricing.planName ?? planLabel(pricing.planKey ?? tenant.planKey);
  const eachMonth = pricing.monthly == null ? null : formatUsd(pricing.monthly);
  const special = pricing.override.monthly;
  // a choice the server refuses is never the next thing to do
  const needsSetup = rows.find(
    (r) => r.state === "needs_setup" && !defs.get(r.key)?.incomplete?.refuse,
  );

  return {
    planName,
    eachMonth,
    specialPrice: special == null ? null : formatUsd(special),
    keptPrice: pricing.setAside ? keptPriceNotUsed(pricing.setAside, planName) : null,
    trialEnds: tenant.trialEndsAt ? formatDate(tenant.trialEndsAt) : null,
    extras: rows.filter((r) => r.billing.charged).map((r) => label(r.key)),
    featuresOn: listed.filter((r) => r.served).length,
    featuresTotal: listed.length,
    exceptions: {
      count: exceptions.length,
      endingThisWeek: overridden.filter((r) =>
        endsThisWeek(r.detail.expiresAt, now, snapshot.endingSoonDays),
      ).length,
    },
    nextStep: needsSetup ? `${label(needsSetup.key)} needs setup.` : null,
    planValue: eachMonth ? `${planName} · ${eachMonth}` : planName,
    settingsValue: !template
      ? null
      : (template.label ?? (template.configured ? "Custom" : "Not set: works as today")),
  };
}
