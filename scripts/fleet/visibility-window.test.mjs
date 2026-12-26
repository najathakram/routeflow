// W-3170: the owner's windows are 12 h; the marker must publish them, and still refuse a longer one.
import test from "node:test";
import assert from "node:assert/strict";
import { buildMarker, parseMarker } from "../lib/visibility-window.mjs";

const marker = (minutes) => {
  const openedAt = "2026-12-25T15:00:00.000Z";
  const deadline = new Date(Date.parse(openedAt) + minutes * 60_000).toISOString();
  return JSON.stringify(buildMarker({ repo: "acme/app", openedAt, deadline, opener: "pc" }));
};

test("a 716 minute window is a valid marker", () => {
  assert.equal(parseMarker(marker(716)).ok, true);
});

test("a 14 hour window is refused", () => {
  assert.deepEqual(parseMarker(marker(14 * 60)), { ok: false, reason: "window-too-long" });
});
