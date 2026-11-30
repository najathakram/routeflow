/**
 * SA-2 — Create Tenant: capability ticks, review sheet, then the tenant's Overview.
 * W-1563: the counter box's label comes from capability-ticks.ts (the profile radios became checkboxes in bo-05).
 * Real backend, super-admin storage state. Creates ONLY a throwaway `ux-audit-*` tenant (an approved test slug).
 */
import { test, expect } from "@playwright/test";
import { HAS_SUPER_ADMIN_CREDS } from "./helpers/constants";
import { CAPABILITY_LABELS } from "../app/(platform-admin)/admin/tenants/[id]/_features/capability-ticks";

test.skip(!HAS_SUPER_ADMIN_CREDS, "PLAYWRIGHT_SA_USERNAME / PLAYWRIGHT_SA_PASSWORD not set");

test("SA-2 create ux-audit-pos tenant with the counter box ticked, review sheet, then Overview", async ({
  page,
}) => {
  const slug = `ux-audit-pos-${Date.now().toString(36)}`;
  await page.goto("/admin/tenants/new");
  await page.getByLabel("Slug").fill(slug);
  await page.getByLabel("Business Name").fill("UX Audit POS");
  await page.getByLabel("Admin Email").fill(`${slug}@example.test`);
  await page.getByLabel("Admin Username").fill("owner");
  await page.getByLabel("Time zone").fill("America/New_York");
  const counterBox = page.getByRole("checkbox", { name: CAPABILITY_LABELS.counter, exact: true });
  await counterBox.check();
  await expect(counterBox).toBeChecked();

  // Create opens the review; nothing is created yet
  await page.getByRole("button", { name: "Create tenant", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Create UX Audit POS?" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText(CAPABILITY_LABELS.counter, { exact: true })).toBeVisible();
  await sheet.getByRole("button", { name: "Create tenant" }).click();

  // The result banner takes focus, then the tenant opens on Overview
  const banner = page.getByTestId("create-banner");
  await expect(banner).toBeFocused();
  await expect(banner).toContainText("Tenant created");
  await banner.getByRole("link", { name: "Open UX Audit POS" }).click();
  await expect(page).toHaveURL(/\/admin\/tenants\/[^/]+\?tab=overview/);
});
