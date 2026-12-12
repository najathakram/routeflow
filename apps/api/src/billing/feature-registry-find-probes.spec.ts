/**
 * W-1954 A1b (audit I33): Find on the Setup panel missed 8 common words. The synonyms ride on every row as
 * `keywords`; each probe must be a keyword of at least one registry row.
 */
import { FEATURE_REGISTRY } from "./feature-registry";

const PROBES = [
  "recurring",
  "subscription",
  "wrong customer",
  "pickup",
  "refund",
  "history",
  "suspend",
  "forcast",
] as const;

describe("W-1954 A1b: Find synonyms cover the audit's failed probes", () => {
  it.each(PROBES)("%s is a keyword of some feature", (probe) => {
    const hits = FEATURE_REGISTRY.filter((f) => f.keywords.includes(probe)).map((f) => f.key);
    expect(hits.length).toBeGreaterThan(0);
  });
});
