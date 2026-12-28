import type { EffectiveFeature, FeatureCategory, FeatureRegistryRow } from "@routeflow/types";
import type { FeatureModeOption, FeatureModeState } from "../_features/types";
import { modeLabel, modeSourceLabel } from "../_features/mode-utils";
import { formatDate } from "./setup-facts";
import type { SetupSnapshot } from "./types";

export type RowControl = "switch" | "link" | "none";
export type RowFilter = "all" | "on" | "off" | "exceptions";

/** One Features row, read off the server's row and the registry. Every word and figure is printed as sent. */
export interface RowModel {
  key: string;
  label: string;
  description: string;
  ifOff: string | null;
  setupSetting: string | null;
  keywords: string[];
  group: string;
  served: boolean;
  /** "On · in Growth": the state, then the reason. */
  status: string;
  /** Who and why: the exception's reason, or how a recent one ended. */
  note: string | null;
  control: RowControl;
  /** The plan already gives it: turning it on again is not a free grant. */
  inPlan: boolean;
  /** The normal route to it, in the server's words and price ("normally part of Scale, $599.00 a month"). */
  normally: string | null;
  isException: boolean;
  ended: boolean;
  /** Nothing to press: listed in "Nothing to set here", outside the filters and their counts. */
  fold: boolean;
  /** The live exception on this row, if any: what a save would clear. */
  override: "GRANT" | "DENY" | null;
  /** A setting with modes (a gate-less configuration row): its choices, the applied one, and the keys that are on. */
  mode: {
    options: FeatureModeOption[];
    state: FeatureModeState;
    effectiveKeys: ReadonlySet<string>;
    /** The mode that means "nobody set it": it reads "Not set: works as today" everywhere. */
    fallback: string;
    /** The server refuses new choices: only the way back is offered, and turning it off is said out loud. */
    refused: boolean;
    /** Feature key to label, so a greyed option names what to turn on, never a key. */
    labels: Readonly<Record<string, string>>;
    /** W-3162: the invoice row only: the two switches its one choice writes, and which is on now. */
    pair?: readonly { label: string; on: boolean }[];
  } | null;
  /** What else a person must do for this feature to work as intended, said on the row (null: nothing to say). */
  follow: { text: string; goTo: string | null } | null;
}

const GROUPS: Partial<Record<FeatureCategory, string>> = {
  what_it_sells: "Selling",
  hand_over: "Handing over",
  how_it_gets_paid: "Getting paid",
  office_tools: "Office tools",
};
export const GROUP_ORDER = ["Selling", "Handing over", "Getting paid", "Office tools", "Other"];

const quoted = (reason?: string) => (reason ? `“${reason}”` : null);

function endedNote(e: SetupSnapshot["recentlyEnded"][number]): string {
  const day = formatDate(e.endedAt);
  const what = e.effect === "GRANT" ? "free" : "turned off";
  const how =
    e.how === "expired"
      ? `Was ${what} until ${day}, now ended`
      : `Was ${what}, ended early on ${day}`;
  return e.reason ? `${how} · ${quoted(e.reason)}` : how;
}

/** W-3162: one row asks for both invoice switches; the server writes both under the first key. */
const PAIR_KEYS = ["invoice_edit_moves_stock", "invoice_edit_before_delivery"];

/** The one wording for a setting nobody has set, on every mode row and radio. */
export const NOT_SET = "Not set: works as today";

const CANT_TURN_BACK =
  "Choose Not set to turn this off. You can't turn it back on until it's ready.";

function statusOf(f: EffectiveFeature, def: FeatureRegistryRow, served: boolean): string {
  // A setting with modes is not on or off: it says the mode that is applied, from the stored value (B1132).
  if (def.config && f.mode) {
    if (f.mode.source === "REGISTRY_DEFAULT" && f.mode.effective === def.config.fallbackMode) {
      return NOT_SET;
    }
    return `${modeLabel(def.config.modes, f.mode.effective)} · ${modeSourceLabel(f.mode)}`;
  }
  const route = f.includedIn?.[0];
  if (f.state === "needs_setup") {
    return def.setupSetting ? `On · needs setup: ${def.setupSetting}` : "On · needs setup";
  }
  if (served) {
    if (f.billing.charged) return "On · extra, charged";
    if (f.why === "override" || f.why === "trial") {
      const until = f.detail.expiresAt
        ? `until ${formatDate(f.detail.expiresAt)}`
        : "with no end date";
      return `On · ${f.why === "trial" ? "trial" : "free"} ${until}`;
    }
    if (f.why === "addon") return "On · extra, free";
    if (f.why === "courtesy") return "On · included for now";
    return f.planGives?.on ? `On · in ${f.planGives.planName}` : "On";
  }
  if (f.why === "override") return "Off · turned off for this business";
  if (route?.kind === "plan") return `Off · part of ${route.name}`;
  if (route?.kind === "extra" && route.monthlyPrice) return `Off · $${route.monthlyPrice} a month`;
  return "Off";
}

function normallyOf(label: string, f: EffectiveFeature): string | null {
  const route = f.includedIn?.[0];
  if (!route) return null;
  const price = route.monthlyPrice ? `, $${route.monthlyPrice} a month` : "";
  return route.kind === "plan"
    ? `${label} is normally part of ${route.name}${price}.`
    : `${label} is normally an extra${price}.`;
}

/** A setting nobody chose: it reads its fallback by default, so the business works as before. */
const isUnset = (
  f: SetupSnapshot["effective"][number],
  def: SetupSnapshot["registry"][number] | undefined,
): boolean =>
  // the mode control's own condition: a setting whose gate is closed has no control, so nothing points at it
  (f.serving || def?.gate.via === "none") &&
  def?.config?.fallbackMode === "unset" &&
  f.mode?.source === "REGISTRY_DEFAULT" &&
  f.mode.effective === "unset";

function followOf(
  key: string,
  label: string,
  served: boolean,
  isException: boolean,
  waitingOn: ReadonlyMap<string, { key: string; label: string }>,
  related: ReadonlySet<string>,
  isSetting: boolean,
  ownUnset: boolean,
  needsSetup: boolean,
): RowModel["follow"] {
  // a setting that is on with its own choice unset says so on its own row, with a way to the choice
  if (isSetting && ownUnset) {
    return { text: `Uses today's behaviour until ${label} is set`, goTo: key };
  }
  // a row that itself still needs setup already says what to do; "Ready" beside it would contradict it
  if (!served || isSetting || needsSetup) return null;
  const w = waitingOn.get(key);
  if (w) return { text: `Uses today's behaviour until ${w.label} is set`, goTo: w.key };
  return related.has(key) || isException
    ? { text: "Ready, nothing else to set", goTo: null }
    : null;
}

/** The rows Setup shows: plain on/off features only (no allowance, internal or release rows), in registry order. */
export function buildRows(snapshot: SetupSnapshot): RowModel[] {
  const defs = new Map(snapshot.registry.map((r) => [r.key, r]));
  const ended = new Map(snapshot.recentlyEnded.map((e) => [e.featureKey, e]));
  const effectiveKeys = new Set(snapshot.effective.filter((f) => f.serving).map((f) => f.key));
  const labels = Object.fromEntries(snapshot.registry.map((r) => [r.key, r.label]));
  // A setting that still needs setup (the server's call) lists the features its choices need: those rows say so.
  const waitingOn = new Map<string, { key: string; label: string }>();
  const related = new Set<string>();
  for (const f of snapshot.effective) {
    const d = defs.get(f.key);
    if (!d?.config) continue;
    for (const o of d.config.modes) {
      for (const need of o.requires ?? []) {
        related.add(need);
        if ((f.state === "needs_setup" || isUnset(f, d)) && !waitingOn.has(need)) {
          waitingOn.set(need, { key: f.key, label: d.label });
        }
      }
    }
  }
  const sides = PAIR_KEYS.map((key) => snapshot.effective.find((f) => f.key === key));
  const pair = sides.every((f) => f?.mode && defs.has(f.key))
    ? sides.map((f) => ({ label: labels[f!.key], on: f!.mode!.effective === "on" }))
    : undefined;
  return snapshot.effective.flatMap((f): RowModel[] => {
    if (pair && f.key === PAIR_KEYS[1]) return [];
    const both = f.key === PAIR_KEYS[0] ? pair : undefined;
    const onSide = both?.find((s) => s.on);
    const offSide = both?.find((s) => !s.on);
    const def = defs.get(f.key);
    // of the release rows only the per-business units switches are listed, and only to be read
    const rollout = def?.release?.stage === "per_tenant_legacy";
    if (!def || def.kind !== "boolean" || def.internal) return [];
    if (def.purpose === "release" && !rollout) return [];
    const fallback = def.config?.fallbackMode;
    // W-2650: a setting with no plan gate is served when a mode is set; the server's `served` only reads plan flags for it
    const moded =
      def.gate.via === "none" &&
      !!def.config &&
      !!f.mode &&
      ![fallback, "off", "unset"].includes(f.mode.effective);
    const served = both ? !!onSide : moded || (f.served ?? f.serving);
    const stored =
      f.mode?.source === "TENANT" && f.mode.value !== fallback ? f.mode.value : undefined;
    const notReady = def.incomplete;
    // "on" for a setting is a stored choice, never the registry's default grant
    const chosen = def.config ? stored !== undefined : served;
    const refused = !!notReady?.refuse;
    // no plan, grant or choice can ever change it
    const never = !def.grant.override && !def.grant.plan && !def.grant.mode;
    const fixed = never && !notReady;
    const fold = rollout || (refused && !chosen) || (never && !(notReady && chosen));
    const actions = f.actions ?? [];
    const live = f.source === "OVERRIDE_GRANT" || f.source === "OVERRIDE_DENY";
    const freeExtra = f.source === "ADDON_SKU" && served && !f.billing.charged;
    const e = live ? undefined : ended.get(f.key);
    const canFlip = actions.includes("GRANT") || actions.includes("DENY");
    return [
      {
        key: f.key,
        label: def.label,
        description: def.description,
        ifOff: def.ifOff ?? null,
        // a refused row asks for nothing: there is no setup to finish
        setupSetting: refused ? null : (def.setupSetting ?? null),
        keywords: [...(f.keywords ?? def.keywords)],
        group: (def.category && GROUPS[def.category]) || "Other",
        served: fixed || (notReady ? chosen : served),
        status: rollout
          ? served
            ? "On"
            : "Off · Needs a data step first"
          : fixed
            ? "Every business has this."
            : notReady
              ? chosen
                ? "On, but not ready yet"
                : "Not ready yet"
              : onSide && offSide
                ? `Half on: "${onSide.label}" is on, "${offSide.label}" is off`
                : statusOf(f, def, served),
        note: rollout
          ? null
          : notReady
            ? refused && chosen
              ? `${notReady.plain} ${CANT_TURN_BACK}`
              : notReady.plain
            : e
              ? endedNote(e)
              : live
                ? quoted(f.detail.reason)
                : null,
        control: rollout
          ? "none"
          : f.billing.charged || f.source === "ADDON_SKU"
            ? "link"
            : canFlip
              ? "switch"
              : "none",
        inPlan: f.planGives?.on === true,
        normally: normallyOf(def.label, f),
        isException: live || freeExtra,
        ended: !!e,
        fold,
        override:
          f.source === "OVERRIDE_GRANT" ? "GRANT" : f.source === "OVERRIDE_DENY" ? "DENY" : null,
        // gated on the reported mode, not on `serving`: a gate-less setting is still changeable while it reads off
        mode:
          def.config && f.mode && (f.serving || def.gate.via === "none") && (!refused || chosen)
            ? {
                // a refused setting offers only the way back and what is already stored
                options: refused
                  ? def.config.modes.filter((o) => o.key === fallback || o.key === stored)
                  : def.config.modes,
                state: f.mode,
                effectiveKeys,
                fallback: def.config.fallbackMode,
                refused,
                labels,
                pair: both,
              }
            : null,
        follow:
          refused || rollout
            ? null
            : followOf(
                f.key,
                def.label,
                served || (!!def.config && def.gate.via === "none"),
                live || freeExtra,
                waitingOn,
                related,
                !!def.config,
                isUnset(f, def),
                f.state === "needs_setup",
              ),
      },
    ];
  });
}

/** The filter's rows, plus (Exceptions only) the ones that ended in the window, listed apart. */
export function filterRows(rows: RowModel[], filter: RowFilter) {
  const current = rows.filter(
    (r) =>
      !r.fold &&
      (filter === "all" ||
        (filter === "on" && r.served) ||
        (filter === "off" && !r.served) ||
        (filter === "exceptions" && r.isException)),
  );
  return { current, ended: filter === "exceptions" ? rows.filter((r) => r.ended && !r.fold) : [] };
}
