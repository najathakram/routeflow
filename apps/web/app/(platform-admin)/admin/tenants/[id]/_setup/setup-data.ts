import { fetchFeatureRegistry, fetchTenantFeaturesRead } from "@/lib/platform-admin/features";
import { fetchTenantPricing } from "@/lib/api/platform-pricing";
import {
  fetchBusinessCapabilities,
  fetchCapabilityPresets,
} from "@/lib/platform-admin/capabilities-contract";
import type { SetupSnapshot, SetupTemplate } from "./types";

/** The template is a nicety on the Settings value: a failed read leaves the value out, never the page. */
async function readTemplate(tenantId: string): Promise<SetupTemplate | null> {
  const [caps, presets] = await Promise.allSettled([
    fetchBusinessCapabilities(tenantId),
    fetchCapabilityPresets(),
  ]);
  if (caps.status !== "fulfilled") return null;
  const key = caps.value.matchedPreset;
  const label =
    presets.status === "fulfilled" && key
      ? (presets.value.find((p) => p.key === key)?.label ?? null)
      : null;
  return { label, configured: caps.value.configured };
}

/** One read per page: features, the registry for names, the price, and the template (G6). Writes nothing. */
export async function loadSetup(tenantId: string): Promise<SetupSnapshot> {
  const [read, registry, pricing, template] = await Promise.all([
    fetchTenantFeaturesRead(tenantId),
    fetchFeatureRegistry(),
    fetchTenantPricing(tenantId),
    readTemplate(tenantId),
  ]);
  return {
    effective: read.effective,
    recentlyEnded: read.recentlyEnded ?? [],
    inputsHash: read.inputsHash ?? null,
    endingSoonDays: read.windows?.endingSoonDays ?? null,
    registry,
    pricing,
    template,
  };
}
