/**
 * SA-963 A-1 (F13), the REAL API, ported to the Setup tab (W-1954 A2c): a row's status ("free until <date>"), its
 * reason and the turned-off wording come off the live resolver. The mocked specs (setup-widths, bo-web-readiness) answer
 * every read themselves, so they cannot see a real `/features/effective` that drops the end date or the reason. This spec
 * writes three real exceptions on the approved `test` tenant through the reviewed change-set endpoint, opens `?tab=setup`
 * and reads the rows; it clears its rows afterwards. Nothing is mocked.
 *
 * Needs a super admin (PLAYWRIGHT_SA_USERNAME / PLAYWRIGHT_SA_PASSWORD, `npm run local:sa`) and the `test` tenant (`npm run local:seed`).
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import fs from "fs";
import path from "path";
import { HAS_SUPER_ADMIN_CREDS } from "./helpers/constants";
import { freshSuperAdminSession } from "./helpers/auth";
import { apiBase } from "./helpers/api";
import { testTenantId } from "./helpers/tenants";

test.skip(!HAS_SUPER_ADMIN_CREDS, "PLAYWRIGHT_SA_USERNAME / PLAYWRIGHT_SA_PASSWORD not set");

const PROOF_DIR = path.join(__dirname, "../../../local-assets/proofs/2026-11-02/f13-source-chips");
fs.mkdirSync(PROOF_DIR, { recursive: true });

const DAY = 24 * 3600 * 1000;
// Enforced-gate keys, so a row never reads "not enforced yet".
const DATED_GRANT = "flag.msrp";
const KEPT_GRANT = "flag.sales_agents";
const DATED_DENY = "tobacco_dealer";
const KEYS = [DATED_GRANT, KEPT_GRANT, DATED_DENY];

/** "Nov 30, 2026": the text Setup's own date helper prints (the browser's own day, same machine). */
function dateText(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

async function adminToken(page: Page): Promise<string> {
  return page.evaluate(() => window.localStorage.getItem("superAdminToken") ?? "");
}

async function readHash(request: APIRequestContext, api: string, headers: Record<string, string>) {
  const res = await request.get(`${api}/features/effective`, { headers });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { inputsHash: string }).inputsHash;
}

test.describe("Setup rows on the real API (SA-963 A-1, ported)", () => {
  let api = "";
  let headers: Record<string, string> = {};

  const save = async (page: Page, changes: Array<Record<string, unknown>>, reason: string) => {
    const expected = await readHash(page.request, api, headers);
    const res = await page.request.post(`${api}/features/changes`, {
      headers,
      data: { expected, reason, changes },
    });
    expect(res.status(), await res.text()).toBeLessThan(300);
  };
  const clear = (page: Page) =>
    save(
      page,
      KEYS.map((key) => ({ type: "override", key, action: "CLEAR" })),
      "e2e sa963 cleanup",
    );

  test.afterEach(async ({ page }) => {
    if (!api) return;
    await clear(page).catch(() => undefined);
  });

  for (const vp of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    test(`the status, the reason and the end date render from the live resolver at ${vp.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(vp);
      await freshSuperAdminSession(page);
      const tenantId = await testTenantId(page);
      headers = { Authorization: `Bearer ${await adminToken(page)}` };
      api = `${apiBase(page.url())}/api/v1/platform-admin/tenants/${tenantId}`;

      // Clear any leftover of ours from a failed earlier run, so the grant cannot refuse.
      await clear(page).catch(() => undefined);

      const grantEnds = new Date(Date.now() + 30 * DAY);
      const denyEnds = new Date(Date.now() + 14 * DAY);
      await save(
        page,
        [
          {
            type: "override",
            key: DATED_GRANT,
            action: "GRANT",
            expiresAt: grantEnds.toISOString(),
          },
          { type: "override", key: KEPT_GRANT, action: "GRANT", expiresAt: null },
          {
            type: "override",
            key: DATED_DENY,
            action: "DENY",
            expiresAt: denyEnds.toISOString(),
          },
        ],
        "e2e sa963 source chips",
      );

      await page.goto(`/admin/tenants/${tenantId}?tab=setup`);
      await page
        .getByRole("navigation", { name: "Sections" })
        .getByRole("button", { name: /^Features/ })
        .click();
      const row = (key: string) => page.locator(`[data-key="${key}"]`);

      // Status and reason, read off the live resolver (not a mock).
      await expect(row(DATED_GRANT)).toContainText(`On · free until ${dateText(grantEnds)}`);
      await expect(row(DATED_GRANT)).toContainText("e2e sa963 source chips");
      await expect(row(KEPT_GRANT)).toContainText("On · free with no end date");
      await expect(row(DATED_DENY)).toContainText("Off · turned off for this business");
      await expect(row(DATED_DENY)).toContainText("e2e sa963 source chips");
      // Never a raw enum.
      for (const key of KEYS) {
        await expect(row(key)).not.toContainText(/\b(COMP|GRANDFATHER|SUPPORT|PILOT|TRIAL)\b/);
      }
      // Proof shot in the gitignored machine-local home (Heavy files policy), never in the repo.
      await page.screenshot({
        path: path.join(PROOF_DIR, `source-chips-${vp.width}.png`),
        fullPage: false,
      });
    });
  }
});
