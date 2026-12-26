import * as React from "react";
import { render, screen, waitFor, fireEvent, within, act } from "@testing-library/react";
import TenantDetailPage from "./page";
import { superAdminClient } from "@/lib/admin-api";
import { REGISTRY_FIXTURE } from "./_features/__fixtures__/registry.fixtures";
import { EFFECTIVE_FIXTURE } from "./_features/__fixtures__/effective.fixtures";
import { diffsFixture } from "./_features/__fixtures__/diffs.fixtures";
import { previewFixture } from "./_features/__fixtures__/preview.fixtures";
import {
  CAPABILITY_PRESETS_FIXTURE,
  capabilitiesFixture,
  capabilitiesPreviewWithBilling,
} from "./_features/__fixtures__/capabilities.fixtures";
import type { BusinessCapabilities } from "@/lib/platform-admin/capabilities-contract";

const TENANT_ID = "tenant-1";

let mockRouteId = TENANT_ID;
const mockRouterPush = jest.fn();
const mockRouterReplace = jest.fn();
let mockSearch = "";
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: mockRouteId }),
  useRouter: () => ({ push: mockRouterPush, replace: mockRouterReplace }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

const mockLoadSetup = jest.fn();
jest.mock("./_setup/setup-data", () => ({
  loadSetup: (...a: unknown[]) => mockLoadSetup(...a),
}));

const mockFetchRegistry = jest.fn();
const mockFetchEffective = jest.fn();
const mockFetchDiffs = jest.fn();
const mockFetchMode = jest.fn();
const mockPreview = jest.fn();
const mockWriteConfig = jest.fn();

// Records the ORDER preview vs. create fire in, across two independently-mocked modules
// (brief D test 4: "submit → preview first (asserted call order), then #795's create").
const callOrder: string[] = [];

jest.mock("@/lib/platform-admin/features", () => ({
  fetchFeatureRegistry: () => mockFetchRegistry(),
  fetchTenantFeaturesEffective: (tenantId: string) => mockFetchEffective(tenantId),
  fetchTenantFeatureDiffs: (tenantId: string) => mockFetchDiffs(tenantId),
  fetchEntitlementsMode: () => mockFetchMode(),
  previewTenantFeatures: (tenantId: string, req: unknown) => {
    callOrder.push("preview");
    return mockPreview(tenantId, req);
  },
  writeTenantFeatureConfig: (tenantId: string, key: string, req: unknown) =>
    mockWriteConfig(tenantId, key, req),
}));

let tenantOverrides: Record<string, unknown> = {};
// The tenant's admin account card (GET .../admin); null = no admin yet.
let mockAdmin: unknown = null;
// W-2458: every admin of the tenant (the reset picker's list); undefined = the read answers `admin` only.
let mockAdmins: unknown[] | undefined;
let mockAdminReadFails = false;
let mockTenantReadFails = false;
// When set, the next admin read answers with this promise instead (a read held in flight).
let mockHeldAdminRead: Promise<{ data: unknown }> | null = null;
// The same for the next read of the business itself.
let mockHeldTenantRead: Promise<{ data: unknown }> | null = null;
let mockAuditLogs: unknown[] = [];

function tenantFixture() {
  return {
    id: TENANT_ID,
    slug: "acme",
    name: "Acme",
    status: "ACTIVE",
    plan: "GROWTH",
    trialEndsAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
    businessName: "Acme",
    primaryColor: null,
    logoKey: null,
    addressLine1: null,
    city: null,
    state: null,
    zip: null,
    country: null,
    phone: null,
    subscription: null,
    counts: { users: 1, customers: 0, orders: 0, drivers: 0, routes: 0, customerLinks: 0 },
    ...tenantOverrides,
  };
}

// The overrides drawer's own registry fetch (a direct superAdminClient.get call, #795-era —
// unrelated to lib/platform-admin/features). B478 (#843) fixed the drawer to read the real
// nested `gate.via`/`gate.state` shape instead of a flat `via` — this fixture must match, or
// `selectedRegistryEntry?.gate.via` crashes with "Cannot read properties of undefined".
const OVERRIDES_REGISTRY_OPTION_FIXTURE = REGISTRY_FIXTURE.map((r) => ({
  key: r.key,
  label: r.label,
  area: r.area,
  kind: r.kind,
  internal: r.internal,
  gate: r.gate,
}));

const mockPost = jest.fn();
const mockSetImpersonation = jest.fn();
const mockProfilePreview = jest.fn();
const mockProfileApply = jest.fn();
let fulfilmentModeValue = "delivery";
/** What `GET .../business-capabilities` answers (BO-05). */
let capabilitiesValue: BusinessCapabilities = capabilitiesFixture();

jest.mock("@/lib/admin-api", () => ({
  superAdminClient: {
    get: jest.fn((url: string) => {
      if (/\/admin$/.test(url)) {
        if (mockHeldAdminRead) {
          const held = mockHeldAdminRead;
          mockHeldAdminRead = null;
          return held;
        }
        if (mockAdminReadFails) return Promise.reject(new Error("Network Error"));
        return Promise.resolve({
          data: { admin: mockAdmin, ...(mockAdmins ? { admins: mockAdmins } : {}) },
        });
      }
      if (/\/audit-logs/.test(url))
        return Promise.resolve({ data: { data: mockAuditLogs, meta: { total: 0, pages: 1 } } });
      if (/\/addons$/.test(url)) return Promise.resolve({ data: [] });
      if (/\/feature-overrides$/.test(url)) return Promise.resolve({ data: [] });
      if (/\/features\/registry$/.test(url))
        return Promise.resolve({ data: OVERRIDES_REGISTRY_OPTION_FIXTURE });
      if (/\/platform-admin\/business-profiles$/.test(url))
        return Promise.resolve({ data: { profiles: CAPABILITY_PRESETS_FIXTURE } });
      if (/\/business-capabilities$/.test(url)) return Promise.resolve({ data: capabilitiesValue });
      if (/\/feature-config\/fulfilment_model$/.test(url))
        return Promise.resolve({ data: { value: fulfilmentModeValue } });
      if (/\/feature-config\/counter_sales$/.test(url))
        return Promise.resolve({ data: { value: "unset" } });
      if (new RegExp(`/tenants/${mockRouteId}$`).test(url) && mockHeldTenantRead) {
        const held = mockHeldTenantRead;
        mockHeldTenantRead = null;
        return held;
      }
      if (new RegExp(`/tenants/${mockRouteId}$`).test(url))
        return mockTenantReadFails
          ? Promise.reject(new Error("Network Error"))
          : Promise.resolve({ data: tenantFixture() });
      // W-2917: a business Ask to Pay can't be used for, so the page is as it was
      if (/\/pay-request$/.test(url)) return Promise.reject(new Error("Network Error"));
      return Promise.resolve({ data: [] });
    }),
    post: jest.fn((url: string, body: unknown) => {
      if (/\/feature-overrides$/.test(url)) {
        callOrder.push("create");
        return mockPost(url, body);
      }
      if (/\/business-capabilities\/preview$/.test(url)) return mockProfilePreview(url, body);
      if (/\/business-capabilities$/.test(url)) return mockProfileApply(url, body);
      return Promise.resolve({ data: {} });
    }),
    patch: jest.fn().mockResolvedValue({ data: {} }),
    delete: jest.fn().mockResolvedValue({ data: {} }),
  },
}));

// Back-office P2: Impersonate records WHICH tenant it started from, so Exit can return there.
jest.mock("@/lib/impersonation", () => ({
  setImpersonation: (...args: unknown[]) => mockSetImpersonation(...args),
}));

// B857: the plan controls read the published catalog (GET /billing/plans via fetchPlanCatalog).
const mockFetchPlanCatalog = jest.fn();
jest.mock("@/lib/api/platform-pricing", () => ({
  ...jest.requireActual("@/lib/api/platform-pricing"),
  fetchPlanCatalog: () => mockFetchPlanCatalog(),
  fetchTenantPricing: (id: string) => mockFetchPricing(id),
}));
// Never answers unless a test says so.
const mockFetchPricing = jest.fn();

jest.mock("@/lib/tenant-cookie", () => ({ setTenantCookie: jest.fn() }));

async function gotoTab(name: string) {
  fireEvent.click(await screen.findByRole("button", { name }));
}

// The Setup tab, then its Settings section: today's business-profile picker lives there until A5 and A6.
async function gotoSetupTab() {
  render(<TenantDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Setup" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Settings/ }));
  await screen.findByText("Current setup");
}

function setSuperAdminToken() {
  const payload = window.btoa(JSON.stringify({ role: "SUPER_ADMIN" }));
  window.localStorage.setItem("superAdminToken", `h.${payload}.s`);
}

beforeEach(() => {
  jest.clearAllMocks();
  callOrder.length = 0;
  window.localStorage.clear();
  setSuperAdminToken();
  mockLoadSetup.mockImplementation(() =>
    Promise.resolve(require("./_setup/setup.fixtures").SNAPSHOT),
  );
  mockFetchRegistry.mockResolvedValue(REGISTRY_FIXTURE);
  mockFetchEffective.mockResolvedValue(EFFECTIVE_FIXTURE);
  mockFetchDiffs.mockResolvedValue(diffsFixture(TENANT_ID));
  mockFetchMode.mockResolvedValue({ mode: "shadow" });
  mockPost.mockResolvedValue({ data: {} });
  mockProfilePreview.mockResolvedValue({ data: capabilitiesPreviewWithBilling() });
  mockProfileApply.mockResolvedValue({ data: {} });
  fulfilmentModeValue = "delivery";
  capabilitiesValue = capabilitiesFixture({
    delivery: true,
    doorPayments: true,
    matchedPreset: "delivery_distributor",
  });
  mockSearch = "";
  tenantOverrides = {};
  mockAdmin = null;
  mockAdmins = undefined;
  mockAdminReadFails = false;
  mockTenantReadFails = false;
  mockHeldAdminRead = null;
  mockHeldTenantRead = null;
  mockFetchPricing.mockReturnValue(new Promise(() => {}));
  mockRouteId = TENANT_ID;
  mockAuditLogs = [];
  mockFetchPlanCatalog.mockResolvedValue(v11Catalog());
});

// v11-shaped published catalog: the public projection never carries invite-only LITE.
function v11Catalog() {
  const entry = (planKey: string, sortOrder: number) => ({
    planKey,
    name: planKey,
    monthlyPrice: "0",
    annualPrice: null,
    isCustom: false,
    sortOrder,
  });
  return {
    version: 11,
    effectiveAt: null,
    plans: [entry("SCALE", 2), entry("STARTER", 0), entry("ENTERPRISE", 3), entry("GROWTH", 1)],
  };
}

function optionValues(select: HTMLElement): string[] {
  return Array.from((select as HTMLSelectElement).options).map((o) => o.value);
}

async function gotoBillingTab() {
  render(<TenantDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Plan & billing" }));
}

describe("REG-B857: tenant plan controls offer the published catalog, not a hardcoded list", () => {
  it("REG-B857 T1: Manual activation offers every catalog plan, GROWTH included, in catalog order", async () => {
    tenantOverrides = { plan: "STARTER", planKey: "STARTER" };
    await gotoBillingTab();
    const select = await screen.findByRole("combobox", { name: "Plan" });
    await waitFor(() =>
      expect(optionValues(select)).toEqual(["STARTER", "GROWTH", "SCALE", "ENTERPRISE"]),
    );
  });

  // W-2967: an untouched select is NOT posted: the server keeps the package (T2 used to expect it posted).
  it("REG-B857 T2: Manual activation shows the tenant's own plan and posts none while untouched", async () => {
    tenantOverrides = { plan: "TEAM", planKey: "GROWTH" };
    await gotoBillingTab();
    const select = (await screen.findByRole("combobox", { name: "Plan" })) as HTMLSelectElement;
    await waitFor(() => expect(optionValues(select)).toContain("GROWTH"));
    expect(select.value).toBe("GROWTH");

    const { superAdminClient } = jest.requireMock("@/lib/admin-api");
    superAdminClient.post.mockResolvedValueOnce({
      data: { plan: "GROWTH", periodEnd: "2026-10-25T00:00:00.000Z" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Activate subscription" }));
    await waitFor(() => expect(superAdminClient.post).toHaveBeenCalledTimes(1));
    expect(superAdminClient.post.mock.calls[0][1].plan).toBeUndefined();
  });

  it.each([
    [true, "Payment recorded. Their card won't be charged."],
    ["pending", "Payment recorded. We're still ending their card payments and will keep trying."],
    [
      "payment_started",
      "Payment recorded. An online payment had already started. If it goes through, refund it in Stripe, unless it is the payment you just recorded.",
    ],
    [false, null],
  ])("W-2917: recording a payment says what happened to the card (%p)", async (ended, line) => {
    tenantOverrides = {
      planKey: "GROWTH",
      subscription: { currentPlan: "TEAM", externalPayment: false, stripeSubId: ended && "sub_1" },
    };
    await gotoBillingTab();
    await screen.findByRole("combobox", { name: "Plan" });
    expect(screen.queryAllByText(/This ends their card payments\./)).toHaveLength(ended ? 1 : 0);
    const { superAdminClient } = jest.requireMock("@/lib/admin-api");
    superAdminClient.post.mockResolvedValueOnce({
      data: { plan: "GROWTH", periodEnd: "2026-10-25T00:00:00.000Z", cardBillingEnded: ended },
    });
    const planReads = () =>
      superAdminClient.get.mock.calls.filter(([u]: [string]) => u.includes("catchup")).length;
    await waitFor(() => expect(planReads()).toBeGreaterThan(0));
    const before = planReads();
    fireEvent.click(screen.getByRole("button", { name: "Activate subscription" }));
    const done = await screen.findByText(/Subscription activated/);
    // the Pricing card reads again how they pay, so its Create link is the right one without a reload
    await waitFor(() => expect(planReads()).toBe(before + 1));
    if (line) expect(done).toHaveTextContent(line);
    else expect(done).not.toHaveTextContent(/Payment recorded/);
  });

  it("an ended-window activation refusal shows the mapped sentence naming the open invoice, not the raw message", async () => {
    tenantOverrides = { plan: "STARTER", planKey: "STARTER" };
    await gotoBillingTab();
    await screen.findByRole("combobox", { name: "Plan" });
    const { superAdminClient } = jest.requireMock("@/lib/admin-api");
    superAdminClient.post.mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          code: "ACTIVATION_PERIOD_ALREADY_ENDED",
          message: "raw server text that must not be shown",
          invoiceNumber: "RF-2026-0042",
          endedOn: "2026-10-01",
          minDays: 41,
        },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Activate subscription" }));
    expect(
      await screen.findByText(
        "Invoice RF-2026-0042 is still open and this payment's window ended on 2026-10-01. Mark it paid or void it in RouteFlow invoices, or activate for at least 41 days.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/raw server text/)).not.toBeInTheDocument();
  });

  it("REG-B857 T3: Change Plan offers the catalog plans with the tenant's resolved plan selected", async () => {
    tenantOverrides = { plan: "TEAM", planKey: "GROWTH" };
    await gotoBillingTab();
    const select = (await screen.findByRole("combobox", { name: "New plan" })) as HTMLSelectElement;
    await waitFor(() =>
      expect(optionValues(select)).toEqual(["STARTER", "GROWTH", "SCALE", "ENTERPRISE"]),
    );
    expect(select.value).toBe("GROWTH");
    expect(screen.getByRole("button", { name: "Change plan" })).toBeDisabled();
  });

  it("pin: a tenant on a plan the catalog does not offer (invite-only LITE) keeps it selected", async () => {
    tenantOverrides = { plan: "LITE", planKey: "LITE" };
    await gotoBillingTab();
    const select = (await screen.findByRole("combobox", { name: "Plan" })) as HTMLSelectElement;
    await waitFor(() => expect(optionValues(select)).toContain("SCALE"));
    expect(optionValues(select)).toEqual(["STARTER", "GROWTH", "SCALE", "ENTERPRISE", "LITE"]);
    expect(select.value).toBe("LITE");
  });

  it("pin: an unreadable catalog falls back to every selectable plan (never the frozen LITE), with a notice", async () => {
    mockFetchPlanCatalog.mockRejectedValue(new Error("down"));
    tenantOverrides = { plan: "STARTER", planKey: "STARTER" };
    await gotoBillingTab();
    const select = await screen.findByRole("combobox", { name: "Plan" });
    // SA-1254 V2 (P-41): and never a key awaiting its catalog row (CORE, ALL_IN). Literal on purpose.
    await waitFor(() =>
      expect(optionValues(select)).toEqual(["STARTER", "GROWTH", "SCALE", "ENTERPRISE"]),
    );
    expect(screen.getByText(/plan catalog unavailable/i)).toBeInTheDocument();
  });
});

describe("Tenant detail page — the Setup tab (business profiles in Settings)", () => {
  it("names the tab Setup: no Features tab, no 'Addons & Features'", async () => {
    render(<TenantDetailPage />);
    expect(await screen.findByRole("button", { name: "Setup" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Addons & Features" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Features" })).not.toBeInTheDocument();
  });

  it("Settings opens with the plain-English current setup, then What this business does; the console is gone", async () => {
    await gotoSetupTab();
    expect(await screen.findByText("Current setup")).toBeInTheDocument();
    expect(
      await screen.findByText("Own delivery: orders go out on the business's own trucks"),
    ).toBeInTheDocument();
    expect(screen.getByText("Counter sales")).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { name: "What this business does" }),
    ).toBeInTheDocument();
    expect(await screen.findByRole("checkbox", { name: "Delivers on own trucks" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Sells at the counter" })).not.toBeChecked();
    expect(screen.queryByRole("radio", { name: /Delivery distributor/ })).toBeNull();
    // FeatureConsole is retired: its rows are Setup's Features section now.
    expect(screen.queryByText("compliance")).toBeNull();
    expect(screen.queryByTestId("features-list")).toBeNull();
  });

  it("previews the ticks live, then Apply (after the billing dialog) writes once and the setup reloads", async () => {
    await gotoSetupTab();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Delivers on own trucks" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Ships by carrier" }));

    await waitFor(() => expect(mockProfilePreview).toHaveBeenCalled());
    expect(mockProfilePreview).toHaveBeenLastCalledWith(
      `/platform-admin/tenants/${TENANT_ID}/business-capabilities/preview`,
      { delivery: false, shipping: true, counter: false },
    );
    expect(mockProfileApply).not.toHaveBeenCalled();
    expect(
      await screen.findByText("Turn off At-door payment collection. Billing stops."),
    ).toBeInTheDocument();

    const stop = await screen.findByRole("button", { name: "Stop billing and apply" });
    await waitFor(() => expect(stop).toBeEnabled());
    fireEvent.click(stop);
    const dialog = await screen.findByRole("alertdialog", { name: "Stop billing for 2 add-ons?" });

    const readsBefore = mockLoadSetup.mock.calls.length;
    fulfilmentModeValue = "ship";
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop billing and apply" }));

    await waitFor(() => expect(mockProfileApply).toHaveBeenCalledTimes(1));
    expect(mockProfileApply).toHaveBeenCalledWith(
      `/platform-admin/tenants/${TENANT_ID}/business-capabilities`,
      // the confirm sends back the previewed plan's fingerprint (#3199)
      { delivery: false, shipping: true, counter: false, planFingerprint: "a".repeat(64) },
    );
    expect(
      await screen.findByText("Ship by carrier: orders are shipped, not delivered"),
    ).toBeInTheDocument();
    // The Setup rows behind it were read again too.
    await waitFor(() => expect(mockLoadSetup.mock.calls.length).toBeGreaterThan(readsBefore));
  });
});

describe("Tenant detail page — Impersonate and Extend trial ask first (back office P1)", () => {
  const post = () => superAdminClient.post as unknown as jest.Mock;
  const calls = (re: RegExp) => post().mock.calls.filter((c) => re.test(String(c[0])));
  const ADMIN = {
    id: "u-1",
    username: "acme_admin",
    email: null,
    status: "ACTIVE",
    createdAt: "2026-01-01T00:00:00.000Z",
    forcePasswordChange: false,
  };

  it("Impersonate: click sends nothing and opens a dialog naming the tenant and its admin; Cancel sends nothing; Confirm sends one request", async () => {
    mockAdmin = ADMIN;
    render(<TenantDetailPage />);
    await screen.findByTestId("tenant-header-actions");
    await act(async () => {}); // the page's one admin read has settled

    fireEvent.click(screen.getByRole("button", { name: "Sign in as admin" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in as admin for Acme (acme)?" });
    expect(within(dialog).getByText("acme_admin")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(calls(/impersonate$/)).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(calls(/impersonate$/)).toHaveLength(0);

    // The confirmed request fails (no admin) so jsdom never navigates; only the request is asserted.
    post().mockRejectedValueOnce({ response: { data: { message: "No active TENANT_ADMIN" } } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in as admin" }));
    const again = await screen.findByRole("dialog", { name: "Sign in as admin for Acme (acme)?" });
    fireEvent.click(within(again).getByRole("button", { name: "Sign in as admin" }));
    await waitFor(() => expect(calls(/impersonate$/)).toHaveLength(1));
    expect(calls(/impersonate$/)[0][0]).toBe("/platform-admin/tenants/tenant-1/impersonate");
    expect(
      await screen.findByText(
        "Acme has no active admin. Create one in Admin Account, then try again.",
      ),
    ).toBeInTheDocument();
  });

  it("Impersonate remembers the source tenant ID (only the id, never a URL) for Exit", async () => {
    mockAdmin = ADMIN;
    render(<TenantDetailPage />);
    await screen.findByTestId("tenant-header-actions");
    await act(async () => {}); // the page's one admin read has settled
    fireEvent.click(screen.getByRole("button", { name: "Sign in as admin" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in as admin for Acme (acme)?" });
    post().mockResolvedValueOnce({
      data: { accessToken: "tok.en.x", impersonatedUser: { username: "acme_admin" } },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in as admin" }));
    await waitFor(() => expect(mockSetImpersonation).toHaveBeenCalledTimes(1));
    expect(mockSetImpersonation).toHaveBeenCalledWith("tok.en.x", "acme", "acme_admin", TENANT_ID);
  });

  it("Extend trial on a SUSPENDED tenant: nothing is sent until Confirm, and the dialog says the status becomes Trial", async () => {
    tenantOverrides = { status: "SUSPENDED" };
    render(<TenantDetailPage />);
    await gotoTab("Plan & billing");
    fireEvent.click(screen.getByRole("button", { name: "Extend trial" }));

    const dialog = await screen.findByRole("dialog", { name: "Extend the trial for Acme (acme)?" });
    expect(
      within(dialog).getByText(
        /Acme \(acme\) is Suspended\. Extending the trial changes its status to Trial until /,
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(calls(/extend-trial$/)).toHaveLength(0);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(calls(/extend-trial$/)).toHaveLength(0);

    post().mockResolvedValueOnce({ data: { trialEndsAt: "2026-10-21T12:00:00.000Z" } });
    fireEvent.click(screen.getByRole("button", { name: "Extend trial" }));
    const again = await screen.findByRole("dialog", { name: "Extend the trial for Acme (acme)?" });
    fireEvent.click(within(again).getByRole("button", { name: "Extend trial" }));
    await waitFor(() => expect(calls(/extend-trial$/)).toHaveLength(1));
    expect(calls(/extend-trial$/)[0]).toEqual([
      "/platform-admin/tenants/tenant-1/extend-trial",
      { days: 14 },
    ]);
    expect(
      await screen.findByText("Trial extended. It ends October 21, 2026."),
    ).toBeInTheDocument();
  });

  it("Extend trial on an ACTIVE tenant is off, with the reason on screen (the server refuses it too)", async () => {
    render(<TenantDetailPage />);
    await gotoTab("Plan & billing");
    const btn = screen.getByRole("button", { name: "Extend trial" });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute("aria-describedby", "extend-trial-hint");
    expect(document.getElementById("extend-trial-hint")).toHaveTextContent(
      "This business is Active, so it can't be put on a trial. Suspend it or change its plan instead.",
    );
    fireEvent.click(btn);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(calls(/extend-trial$/)).toHaveLength(0);
  });

  it.each(["ACTIVE", "SUSPENDED", "READ_ONLY"])(
    "Extend trial stays VISIBLE on a %s tenant, with a 'Not on a trial.' note (never hidden)",
    async (status) => {
      tenantOverrides = { status };
      render(<TenantDetailPage />);
      await gotoTab("Plan & billing");
      expect(screen.getByRole("heading", { name: "Extend Trial" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Extend trial" })).toBeInTheDocument();
      expect(screen.getByLabelText("Days")).toBeInTheDocument();
      expect(screen.getByText("Not on a trial.")).toBeInTheDocument();
      // ACTIVE is blocked (the server refuses it); the others may still be put on a trial.
      const btn = screen.getByRole("button", { name: "Extend trial" });
      if (status === "ACTIVE") expect(btn).toBeDisabled();
      else expect(btn).toBeEnabled();
    },
  );

  it("on a TRIAL tenant there is no 'Not on a trial.' note and Extend trial is enabled", async () => {
    tenantOverrides = { status: "TRIAL" };
    render(<TenantDetailPage />);
    await gotoTab("Plan & billing");
    expect(screen.queryByText("Not on a trial.")).toBeNull();
    expect(screen.getByRole("button", { name: "Extend trial" })).toBeEnabled();
  });

  it("W-2917: the control shows the new end date before the tap, counted from an end still ahead", async () => {
    tenantOverrides = { status: "TRIAL", trialEndsAt: "2099-01-01T12:00:00.000Z" };
    render(<TenantDetailPage />);
    await gotoTab("Plan & billing");
    fireEvent.change(screen.getByRole("spinbutton", { name: "Days" }), { target: { value: "7" } });
    expect(screen.getByText("New end date: January 8, 2099")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("spinbutton", { name: "Days" }), { target: { value: "0" } });
    expect(screen.queryByText(/New end date/)).toBeNull();
  });

  it("a race: the server's coded refusal reads the fixed Active-tenant copy, never its raw text", async () => {
    tenantOverrides = { status: "SUSPENDED" };
    post().mockRejectedValueOnce({
      response: {
        status: 409,
        data: { code: "TENANT_TRIAL_EXTEND_NOT_ALLOWED", message: "raw internal wording" },
      },
    });
    render(<TenantDetailPage />);
    await gotoTab("Plan & billing");
    fireEvent.click(screen.getByRole("button", { name: "Extend trial" }));
    const dialog = await screen.findByRole("dialog", { name: "Extend the trial for Acme (acme)?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Extend trial" }));
    expect(
      await screen.findByText(
        "This business is Active, so it can't be put on a trial. Suspend it or change its plan instead.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/raw internal wording/)).toBeNull();
  });

  it("Extend trial on a TRIAL tenant: the dialog states the end date and says nothing about a status change", async () => {
    tenantOverrides = { status: "TRIAL" };
    render(<TenantDetailPage />);
    await gotoTab("Plan & billing");
    fireEvent.click(screen.getByRole("button", { name: "Extend trial" }));
    const dialog = await screen.findByRole("dialog", { name: "Extend the trial for Acme (acme)?" });
    expect(within(dialog).getByText(/^The trial will end on /)).toBeInTheDocument();
    expect(within(dialog).queryByText(/changes its status to Trial/)).not.toBeInTheDocument();
  });
});

describe("Tenant detail page — Suspend and Delete ask first (back office P1)", () => {
  const client = () => superAdminClient as unknown as { patch: jest.Mock; delete: jest.Mock };
  const statusPatches = () =>
    client().patch.mock.calls.filter((c) => /\/status$/.test(String(c[0])));

  it("Suspend: nothing is sent until Confirm; the dialog names the tenant and slug; Cancel sends nothing", async () => {
    render(<TenantDetailPage />);
    await screen.findByTestId("tenant-header-actions");
    fireEvent.click(screen.getByRole("button", { name: "Suspend" }));
    const dialog = await screen.findByRole("dialog", { name: 'Suspend "Acme (acme)"?' });
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(statusPatches()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(statusPatches()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Suspend" }));
    const again = await screen.findByRole("dialog", { name: 'Suspend "Acme (acme)"?' });
    fireEvent.click(within(again).getByRole("button", { name: "Suspend" }));
    await waitFor(() => expect(statusPatches()).toHaveLength(1));
    expect(statusPatches()[0]).toEqual([
      "/platform-admin/tenants/tenant-1/status",
      { status: "SUSPENDED" },
    ]);
  });

  it("Reactivate stays a single click (it restores access, it removes nothing)", async () => {
    tenantOverrides = { status: "SUSPENDED" };
    render(<TenantDetailPage />);
    await screen.findByTestId("tenant-header-actions");
    fireEvent.click(screen.getByRole("button", { name: "Reactivate" }));
    await waitFor(() => expect(statusPatches()).toHaveLength(1));
    expect(statusPatches()[0][1]).toEqual({ status: "ACTIVE" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each(["ACTIVE", "TRIAL", "READ_ONLY"])(
    "Delete business is visible but DIM for a %s tenant, with the reason on screen (P2 flips the P1 enabled pin)",
    async (status) => {
      tenantOverrides = { status };
      render(<TenantDetailPage />);
      await gotoTab("Business details");
      const del = screen.getByRole("button", { name: "Delete business" });
      expect(del).toBeDisabled();
      expect(del).toHaveAttribute("aria-describedby", "delete-tenant-hint");
      expect(document.getElementById("delete-tenant-hint")).toHaveTextContent(
        "Only a suspended business can be deleted. Suspend it first, then delete.",
      );
      fireEvent.click(del);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(client().delete).not.toHaveBeenCalled();
    },
  );

  it("Delete business is enabled once the tenant is SUSPENDED, and the suspend-first line is gone", async () => {
    tenantOverrides = { status: "SUSPENDED" };
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    expect(screen.getByRole("button", { name: "Delete business" })).toBeEnabled();
    expect(document.getElementById("delete-tenant-hint")).toBeNull();
  });

  it("N5: while a Suspend is in flight the Suspend button is disabled (its busy key is the real one)", async () => {
    let release: (v: unknown) => void = () => {};
    client().patch.mockImplementationOnce(() => new Promise((r) => (release = r)));
    render(<TenantDetailPage />);
    await screen.findByTestId("tenant-header-actions");
    fireEvent.click(screen.getByRole("button", { name: "Suspend" }));
    const dialog = await screen.findByRole("dialog", { name: 'Suspend "Acme (acme)"?' });
    fireEvent.click(within(dialog).getByRole("button", { name: "Suspend" }));
    await waitFor(() => expect(statusPatches()).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Suspend" })).toBeDisabled());
    release({ data: {} });
    await waitFor(() => expect(screen.getByRole("button", { name: "Suspend" })).toBeEnabled());
  });

  it("Delete: the type-the-slug dialog gates the button; DELETE is sent once and the page navigates away", async () => {
    tenantOverrides = { status: "SUSPENDED" };
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    fireEvent.click(screen.getByRole("button", { name: "Delete business" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Acme (acme)?" });
    const del = within(dialog).getByRole("button", { name: "Delete business" });
    expect(del).toBeDisabled();
    expect(client().delete).not.toHaveBeenCalled();

    fireEvent.change(
      within(dialog).getByLabelText("Type the business web name to confirm deletion"),
      {
        target: { value: "acme" },
      },
    );
    fireEvent.click(del);
    await waitFor(() => expect(client().delete).toHaveBeenCalledTimes(1));
    expect(client().delete).toHaveBeenCalledWith("/platform-admin/tenants/tenant-1");
    await waitFor(() => expect(mockRouterPush).toHaveBeenCalledWith("/admin/tenants"));
  });

  it("a server refusal shows FIXED copy inside the dialog, which stays open; no navigation", async () => {
    tenantOverrides = { status: "SUSPENDED" };
    client().delete.mockRejectedValueOnce({
      response: { status: 400, data: { message: "Tenant must be SUSPENDED (internal state 7)" } },
    });
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    fireEvent.click(screen.getByRole("button", { name: "Delete business" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Acme (acme)?" });
    fireEvent.change(
      within(dialog).getByLabelText("Type the business web name to confirm deletion"),
      {
        target: { value: "acme" },
      },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete business" }));
    expect(
      await within(dialog).findByText(
        "Only a suspended business can be deleted. Suspend it first, then delete.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/internal state 7/)).toBeNull();
    // N4: ONE message (inside the dialog), not a second banner on the page behind it.
    expect(
      screen.getAllByText(
        "Only a suspended business can be deleted. Suspend it first, then delete.",
      ),
    ).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "Delete Acme (acme)?" })).toBeInTheDocument();
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("Escape closes the delete dialog and sends nothing", async () => {
    tenantOverrides = { status: "SUSPENDED" };
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    fireEvent.click(screen.getByRole("button", { name: "Delete business" }));
    await screen.findByRole("dialog", { name: "Delete Acme (acme)?" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(client().delete).not.toHaveBeenCalled();
  });

  it("Extend trial: days cleared / 0 / over 365 block Confirm with a plain line and send nothing", async () => {
    tenantOverrides = { status: "TRIAL" };
    render(<TenantDetailPage />);
    await gotoTab("Plan & billing");
    fireEvent.change(screen.getByLabelText("Days"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Extend trial" }));
    const dialog = await screen.findByRole("dialog", { name: "Extend the trial for Acme (acme)?" });
    expect(within(dialog).getByText("Enter 1–365 days.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Extend trial" })).toBeDisabled();
    expect(within(dialog).queryByText(/Invalid Date/)).toBeNull();
    expect(
      (superAdminClient.post as unknown as jest.Mock).mock.calls.filter((c) =>
        /extend-trial$/.test(String(c[0])),
      ),
    ).toHaveLength(0);
  });

  it("a failed Extend trial shows fixed copy, not the server's text", async () => {
    tenantOverrides = { status: "TRIAL" };
    (superAdminClient.post as unknown as jest.Mock).mockRejectedValueOnce({
      response: { data: { message: "prisma: unique constraint failed" } },
    });
    render(<TenantDetailPage />);
    await gotoTab("Plan & billing");
    fireEvent.click(screen.getByRole("button", { name: "Extend trial" }));
    const dialog = await screen.findByRole("dialog", { name: "Extend the trial for Acme (acme)?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Extend trial" }));
    expect(await screen.findByText("Couldn't extend the trial. Try again.")).toBeInTheDocument();
    expect(screen.queryByText(/prisma/)).toBeNull();
  });
});

describe("SA-1: the tab lives in the URL (?tab=)", () => {
  it("no ?tab= opens Overview", async () => {
    render(<TenantDetailPage />);
    await screen.findByRole("button", { name: "Setup" });
    expect(screen.queryByRole("navigation", { name: "Sections" })).toBeNull();
  });

  it("?tab=features (an old link) opens Setup and rewrites the URL to it", async () => {
    mockSearch = "tab=features";
    render(<TenantDetailPage />);
    expect(await screen.findByRole("navigation", { name: "Sections" })).toBeInTheDocument();
    await waitFor(() =>
      expect(mockRouterReplace).toHaveBeenCalledWith(`/admin/tenants/${TENANT_ID}?tab=setup`, {
        scroll: false,
      }),
    );
  });

  // R26: every old tab key opens its new tab, and the address bar is rewritten to it.
  it.each([
    ["addons", "setup", "See History"],
    ["config", "details", "Business Address & Contact"],
    ["snapshots", "history", "Configuration snapshots"],
    ["audit", "history", "Configuration snapshots"],
  ])("R26: the old ?tab=%s opens %s and rewrites the URL", async (old, next, marker) => {
    mockSearch = `tab=${old}`;
    render(<TenantDetailPage />);
    expect(await screen.findByText(new RegExp(marker))).toBeInTheDocument();
    await waitFor(() =>
      expect(mockRouterReplace).toHaveBeenCalledWith(`/admin/tenants/${TENANT_ID}?tab=${next}`, {
        scroll: false,
      }),
    );
  });

  it("W-1954: ?tab=setup opens the Setup tab with no redirect; Setup is a tab in the strip", async () => {
    mockSearch = "tab=setup";
    render(<TenantDetailPage />);
    expect(await screen.findByRole("navigation", { name: "Sections" })).toBeInTheDocument();
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Setup" })).toBeInTheDocument();
  });

  it("the ?focus=capabilities link opens Setup on Settings, where the profile picker is", async () => {
    mockSearch = "tab=features&focus=capabilities";
    render(<TenantDetailPage />);
    expect(await screen.findByText("Current setup")).toBeInTheDocument();
  });

  it("R26: the old ?tab=billing still opens Plan & billing with no rewrite", async () => {
    mockSearch = "tab=billing";
    render(<TenantDetailPage />);
    expect(await screen.findByRole("heading", { name: "Current plan" })).toBeInTheDocument();
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it("an unknown ?tab= falls back to Overview", async () => {
    mockSearch = "tab=nonsense";
    render(<TenantDetailPage />);
    await screen.findByRole("button", { name: "Setup" });
    expect(screen.queryByRole("navigation", { name: "Sections" })).toBeNull();
  });

  it("clicking a tab shows it AND writes ?tab= with router.replace (never push)", async () => {
    render(<TenantDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Setup" }));
    expect(await screen.findByRole("navigation", { name: "Sections" })).toBeInTheDocument();
    expect(mockRouterReplace).toHaveBeenCalledWith(`/admin/tenants/${TENANT_ID}?tab=setup`, {
      scroll: false,
    });
    expect(mockRouterPush).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Plan & billing" }));
    expect(mockRouterReplace).toHaveBeenLastCalledWith(`/admin/tenants/${TENANT_ID}?tab=billing`, {
      scroll: false,
    });
  });
});

describe("SA-1: only the server's matched preset is marked 'Current'", () => {
  const openMenu = async () => {
    await gotoSetupTab();
    fireEvent.click(await screen.findByRole("button", { name: "Start from…" }));
  };

  it("marks the preset the server matched, and no other row", async () => {
    await openMenu();
    expect(
      await screen.findByRole("menuitem", { name: "Delivery, current setup" }),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Current")).toHaveLength(1);
  });

  it("a tenant nobody set up shows no marker and nothing ticked", async () => {
    capabilitiesValue = capabilitiesFixture({ configured: false });
    fulfilmentModeValue = "unset";
    await openMenu();
    expect(screen.queryByText("Current")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Delivers on own trucks" })).not.toBeChecked();
  });

  it("a setup no preset equals shows no marker", async () => {
    capabilitiesValue = capabilitiesFixture({ shipping: true, counter: true, matchedPreset: null });
    await openMenu();
    expect(screen.queryByText("Current")).toBeNull();
  });
});

describe("W-2918: a sign-up is waiting", () => {
  const WAITING = {
    id: "u4",
    username: "new_admin",
    email: "new@acme.com",
    status: "INACTIVE",
    createdAt: "2026-12-20T15:00:00.000Z",
    forcePasswordChange: false,
    pendingSignup: true,
  };
  beforeEach(() => {
    // A counter business: "Ready to take a sale?" stays on Overview.
    capabilitiesValue = capabilitiesFixture({ counter: true, counterCapability: "always" });
  });

  it("the card is at the top of Overview; the password survives the re-read and a tab change", async () => {
    mockAdmin = WAITING;
    tenantOverrides = { status: "READ_ONLY", trialEndsAt: "2026-01-06T15:00:00.000Z" };
    render(<TenantDetailPage />);
    expect(await screen.findByText("The trial ended January 6, 2026.")).toBeInTheDocument();
    const card = await screen.findByRole("heading", { name: "Waiting to confirm" });
    const ready = await screen.findByRole("heading", { name: "Ready to take a sale?" });
    expect(card.compareDocumentPosition(ready) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText("Read-only").length).toBeGreaterThan(0);
    (superAdminClient.post as unknown as jest.Mock).mockImplementationOnce(() => {
      mockAdmin = { ...WAITING, status: "ACTIVE", pendingSignup: false, forcePasswordChange: true };
      tenantOverrides = { status: "TRIAL" }; // the let-in started the trial
      return Promise.resolve({
        data: { userId: "u4", username: "new_admin", slug: "acme", tempPassword: "XXXXXX-XXXXXX" },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Let them in" }));
    expect(await screen.findByLabelText("Temporary password")).toHaveTextContent("XXXXXX-XXXXXX");
    await waitFor(() => expect(screen.queryAllByText("Read-only")).toHaveLength(0));
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(screen.getByLabelText("Temporary password")).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Overview" }));
    expect(screen.getByLabelText("Temporary password")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("heading", { name: "They can sign in now" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Waiting to confirm" })).toBeNull();
  });

  it("let in, rename, a failed re-read: the card stays and gives out the new Workspace ID (W-2916)", async () => {
    mockAdmin = WAITING;
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<TenantDetailPage />);
    (superAdminClient.post as unknown as jest.Mock).mockImplementationOnce(() =>
      Promise.resolve({
        data: { userId: "u4", username: "new_admin", slug: "acme", tempPassword: "XXXXXX-XXXXXX" },
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Let them in" }));
    await screen.findByLabelText("Temporary password");
    await gotoTab("Business details");
    fireEvent.click(await screen.findByRole("button", { name: "Change" }));
    fireEvent.change(screen.getByLabelText("New Workspace ID"), { target: { value: "acme-new" } });
    (superAdminClient.patch as unknown as jest.Mock).mockImplementationOnce(() => {
      mockTenantReadFails = true; // the signal drops right after the save
      return Promise.resolve({ data: { changed: true, slug: "acme-new", emailedTo: [] } });
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/^Changed to acme-new\./);
    await act(async () => {});
    expect(screen.queryByText("Failed to load tenant")).toBeNull();
    await gotoTab("Overview");
    expect(screen.getByLabelText("Workspace ID")).toHaveTextContent("acme-new");
    fireEvent.click(screen.getByRole("button", { name: "Copy all three" }));
    await screen.findByRole("button", { name: "Copied" });
    expect(writeText).toHaveBeenCalledWith(
      "Workspace ID: acme-new\nUsername: new_admin\nTemporary password: XXXXXX-XXXXXX",
    );
  });

  it.each([
    ["Let them in", WAITING, ["Let them in"], "They can sign in now"],
    [
      "an ordinary reset",
      { ...WAITING, status: "ACTIVE", pendingSignup: false },
      ["Reset admin password", "Reset password"],
      "Admin password reset",
    ],
  ])(
    "%s in Business details: the password survives failed reads and a tab change, until Done",
    async (_n, admin, presses, heading) => {
      mockAdmin = admin;
      render(<TenantDetailPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Business details" }));
      await screen.findByRole("button", { name: presses[0] });
      (superAdminClient.post as unknown as jest.Mock).mockImplementationOnce(() => {
        mockAdminReadFails = mockTenantReadFails = true; // the signal drops right after the press
        return Promise.resolve({
          data: {
            username: "new_admin",
            slug: "acme",
            tempPassword: "XXXXXX-XXXXXX",
            emailSkippedReason: "no-email",
          },
        });
      });
      const details = () => within(screen.getByTestId("delete-zone").parentElement as HTMLElement);
      for (const name of presses) fireEvent.click(details().getByRole("button", { name }));
      expect(await details().findByLabelText("Temporary password")).toBeVisible();
      await act(async () => {});
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Overview" }));
      expect(screen.queryByLabelText("Temporary password")).toBeNull();
      const tab = screen.getByRole("button", { name: "Business details" });
      tab.focus();
      fireEvent.click(tab);
      expect(details().getByRole("heading", { name: heading })).toBeInTheDocument();
      expect(details().getByLabelText("Temporary password")).toHaveTextContent("XXXXXX-XXXXXX");
      expect(tab).toHaveFocus();
      fireEvent.click(details().getByRole("button", { name: "Done" }));
      expect(screen.queryByLabelText("Temporary password")).toBeNull();
    },
  );

  it("on Overview the password survives a failed read of the business", async () => {
    mockAdmin = WAITING;
    render(<TenantDetailPage />);
    const button = await screen.findByRole("button", { name: "Let them in" });
    (superAdminClient.post as unknown as jest.Mock).mockImplementationOnce(() => {
      mockTenantReadFails = true;
      return Promise.resolve({
        data: { username: "new_admin", slug: "acme", tempPassword: "XXXXXX-XXXXXX" },
      });
    });
    fireEvent.click(button);
    await screen.findByLabelText("Temporary password");
    await act(async () => {});
    expect(screen.getByLabelText("Temporary password")).toBeVisible();
    expect(screen.queryByText("Failed to load tenant")).toBeNull();
  });

  it("Business details keeps its card, and nobody waiting means no card on Overview", async () => {
    mockAdmin = WAITING;
    const { unmount } = render(<TenantDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Business details" }));
    expect(await screen.findByRole("button", { name: "Let them in" })).toBeInTheDocument();
    unmount();
    mockAdmin = { ...WAITING, status: "ACTIVE", pendingSignup: false };
    render(<TenantDetailPage />);
    await screen.findByRole("heading", { name: "Ready to take a sale?" });
    expect(screen.queryByRole("button", { name: "Let them in" })).toBeNull();
  });
});

describe("SA-3: the Readiness card on Overview", () => {
  beforeEach(() => {
    capabilitiesValue = capabilitiesFixture({ counter: true, counterCapability: "always" });
  });

  it("is the first card, above Business info, and the fix anchors exist", async () => {
    const { container } = render(<TenantDetailPage />);
    const heading = await screen.findByRole("heading", { name: "Ready to take a sale?" });
    const info = await screen.findByRole("heading", { name: "Business info" });
    expect(heading.compareDocumentPosition(info) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector("#admin-account")).toBeNull(); // the admin card lives on Business details
  });

  it("?focus=admin-account focuses the Admin Account card and the Create admin link points at it", async () => {
    mockSearch = "focus=admin-account";
    render(<TenantDetailPage />);
    const card = await waitFor(() => {
      const el = document.getElementById("admin-account");
      expect(el).not.toBeNull();
      expect(el).toHaveFocus();
      return el as HTMLElement;
    });
    expect(card).toHaveAttribute("tabindex", "-1");
    // The old tab-less link lands on Business details and the address bar says so.
    await waitFor(() =>
      expect(mockRouterReplace).toHaveBeenCalledWith(
        `/admin/tenants/${TENANT_ID}?focus=admin-account&tab=details`,
        { scroll: false },
      ),
    );
  });

  it("fetches the admin once, and Create admin flips the Has an admin row without a refetch", async () => {
    mockAdmin = null;
    (superAdminClient.post as unknown as jest.Mock).mockImplementationOnce(() =>
      Promise.resolve({
        data: { id: "u-9", username: "new_admin", email: "a@b.co", status: "ACTIVE" },
      }),
    );
    render(<TenantDetailPage />);
    const rowOf = async () =>
      (await screen.findByText("Has an admin")).closest("li") as HTMLElement;
    await waitFor(async () =>
      expect(within(await rowOf()).getByText(/Not ready/)).toBeInTheDocument(),
    );
    const adminGets = () =>
      (superAdminClient.get as unknown as jest.Mock).mock.calls.filter((c) =>
        /\/admin$/.test(String(c[0])),
      );
    expect(adminGets()).toHaveLength(1);
    await gotoTab("Business details");
    fireEvent.click(await screen.findByRole("button", { name: "Create admin account" }));
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "new_admin" } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@b.co" } });
    fireEvent.click(screen.getByRole("button", { name: "Create admin" }));
    await gotoTab("Overview");
    await waitFor(async () => expect(within(await rowOf()).queryByText(/Not ready/)).toBeNull());
    expect(within(await rowOf()).getByText(/Ready/)).toBeInTheDocument();
    expect(adminGets()).toHaveLength(1);
  });
});

// BO-08: the Overview and Billing grids must be able to shrink to a 390px viewport. jsdom cannot
// measure layout, so these pin the structure that makes it true: a one-column base track
// (`grid-cols-1` is minmax(0,1fr); an implicit column is auto and grows to the audit table's
// min-content, which made main.scrollWidth 559 at 390), two columns from lg, shrinkable items, and
// the audit table scrolling inside its own box. Playwright: e2e/bo-web-overview-fit.spec.ts.
describe("BO-08: the Overview and Billing grids fit a narrow screen", () => {
  const cardOf = (title: string) =>
    screen.getByRole("heading", { name: title }).closest("div.rounded-xl") as HTMLElement;

  it("Overview: one column by default, two from lg, items can shrink", async () => {
    mockAuditLogs = [
      {
        id: "log-1",
        action: "BUSINESS_PROFILE_APPLIED",
        actionLabel: "Business profile applied",
        entityType: "Tenant",
        entityId: TENANT_ID,
        userId: "u-1",
        ip: null,
        createdAt: "2026-10-17T10:00:00.000Z",
        actor: { email: "a-very-long-address-for-a-platform-admin@example.com", isPlatform: true },
      },
    ];
    render(<TenantDetailPage />);
    const grid = (await screen.findByRole("heading", { name: "Business info" })).closest(
      "div.grid",
    ) as HTMLElement;
    expect(grid).toHaveClass("grid-cols-1", "lg:grid-cols-2");
    for (const title of ["Business info", "Recent audit logs"]) {
      const card = cardOf(title);
      expect(card.parentElement).toBe(grid);
      expect(card).toHaveClass("min-w-0");
    }
  });

  it("Overview: the audit table scrolls inside its own box", async () => {
    mockAuditLogs = [
      {
        id: "log-1",
        action: "BUSINESS_PROFILE_APPLIED",
        actionLabel: "Business profile applied",
        entityType: "Tenant",
        entityId: TENANT_ID,
        userId: "u-1",
        ip: null,
        createdAt: "2026-10-17T10:00:00.000Z",
        actor: null,
      },
    ];
    render(<TenantDetailPage />);
    const region = await screen.findByRole("region", { name: "Recent audit log entries" });
    expect(region).toHaveClass("overflow-x-auto");
    expect(within(region).getByRole("table")).toBeInTheDocument();
    expect(cardOf("Recent audit logs")).toContainElement(region);
  });

  it("W-2006: the Recent audit logs card says internal pickup records are not listed", async () => {
    render(<TenantDetailPage />);
    await screen.findByRole("heading", { name: "Recent audit logs" });
    expect(
      within(cardOf("Recent audit logs")).getByText(
        "Internal counter pickup records are not listed here.",
      ),
    ).toBeInTheDocument();
  });

  it("Billing: one column by default, two from lg, items can shrink", async () => {
    render(<TenantDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Plan & billing" }));
    const grid = (await screen.findByRole("heading", { name: "Current plan" })).closest(
      "div.grid",
    ) as HTMLElement;
    expect(grid).toHaveClass("grid-cols-1", "lg:grid-cols-2");
    for (const title of ["Current plan", "Subscription", "Manual activation", "Stripe actions"]) {
      const card = cardOf(title);
      expect(card.parentElement).toBe(grid);
      expect(card).toHaveClass("min-w-0");
    }
  });
});

describe("B1271: the one-time temporary password of a new tenant admin stays on screen", () => {
  it("shows the password after Create admin, even though the tenant is refetched", async () => {
    const { superAdminClient: client } = jest.requireMock("@/lib/admin-api");
    client.post.mockImplementationOnce((url: string) => {
      expect(url).toMatch(/\/tenants\/tenant-1\/admin$/);
      return Promise.resolve({
        data: {
          id: "u-9",
          username: "newadmin",
          email: "n@acme.test",
          status: "ACTIVE",
          createdAt: "2026-10-27T10:00:00.000Z",
          forcePasswordChange: true,
          tempPassword: "Temp-Pass-123",
        },
      });
    });
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    fireEvent.click(await screen.findByRole("button", { name: "Create admin account" }));
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "newadmin" } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "n@acme.test" } });
    const tenantReads = () =>
      client.get.mock.calls.filter(([u]: [string]) =>
        new RegExp(`/tenants/${mockRouteId}$`).test(u),
      ).length;
    const before = tenantReads();
    // The refetch takes real time (network), so the loading gate is actually rendered.
    let finishRefetch: () => void = () => {};
    const defaultGet = client.get.getMockImplementation();
    client.get.mockImplementation((url: string) => {
      if (new RegExp(`/tenants/${mockRouteId}$`).test(url)) {
        return new Promise((resolve) => {
          finishRefetch = () => resolve({ data: tenantFixture() });
        });
      }
      return defaultGet(url);
    });
    fireEvent.click(screen.getByRole("button", { name: "Create admin" }));
    await waitFor(() => expect(tenantReads()).toBeGreaterThan(before));
    await act(async () => {
      finishRefetch();
    });
    await waitFor(() => expect(screen.queryByText("Loading tenant…")).not.toBeInTheDocument());
    client.get.mockImplementation(defaultGet);
    expect(screen.getByText("Temp-Pass-123")).toBeInTheDocument();
  });
});

// W-2458: the reset card and the Admin Account panel it sits beside.
describe("W-2458: reset card polish on the tenant page", () => {
  const JO = {
    id: "u-1",
    username: "jo_admin",
    email: "jo@acme.com",
    status: "ACTIVE",
    createdAt: "2026-01-01T00:00:00.000Z",
    forcePasswordChange: false,
  };
  const SAM = { ...JO, id: "u-2", username: "sam_admin", email: "sam@acme.com" };
  const panel = () => document.getElementById("admin-account") as HTMLElement;
  const adminGets = () =>
    (superAdminClient.get as unknown as jest.Mock).mock.calls.filter((c) =>
      /\/admin$/.test(String(c[0])),
    );

  it("a failed admin read says so and offers one Reload admin account button, in the panel, quietly", async () => {
    mockAdminReadFails = true;
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    const reloads = await screen.findAllByRole("button", { name: "Reload admin account" });
    expect(reloads).toHaveLength(1);
    expect(panel()).toContainElement(reloads[0]);
    expect(reloads[0]).toHaveClass("!min-h-[44px]");
    expect(screen.queryByText("No admin account found")).toBeNull();
    expect(within(panel()).getByText(/We couldn't load the admin account/)).toBeInTheDocument();

    mockAdminReadFails = false;
    mockAdmin = JO;
    fireEvent.click(reloads[0]);
    // Quiet: the card never drops back to its loading line.
    expect(screen.queryByText("Loading the admin account…")).toBeNull();
    await waitFor(() => expect(within(panel()).getByText("jo_admin")).toBeInTheDocument());
    expect(adminGets()).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Reload admin account" })).toBeNull();
  });

  it("after a reset the Force password change row updates and the one-time password stays on screen", async () => {
    mockAdmin = JO;
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    const row = async () =>
      (await within(panel()).findByText("Force password change")).closest("div") as HTMLElement;
    expect(within(await row()).getByText("No")).toBeInTheDocument();
    (superAdminClient.post as unknown as jest.Mock).mockImplementationOnce(() => {
      mockAdmin = { ...JO, forcePasswordChange: true }; // what the server now holds
      return Promise.resolve({
        data: {
          username: "jo_admin",
          tempPassword: "Temp-Pass-456",
          emailSent: false,
          emailSkippedReason: "no-email",
        },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Reset admin password" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    await waitFor(async () => expect(within(await row()).getByText("Yes")).toBeInTheDocument());
    expect(screen.getByText("Temp-Pass-456")).toBeInTheDocument();
    expect(screen.queryByText("Loading the admin account…")).toBeNull();
    expect(screen.queryByText("Reloading…")).toBeNull();
    expect(screen.queryByText(/Still couldn't load the admin account/)).toBeNull();
  });

  it("while the Reload button's read runs it reads Reloading… and is disabled", async () => {
    mockAdminReadFails = true;
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    const button = await screen.findByRole("button", { name: "Reload admin account" });
    // The read is held open: the button shows it is working.
    let release: (v: { data: unknown }) => void = () => {};
    mockHeldAdminRead = new Promise((res) => (release = res));
    mockAdminReadFails = false;
    fireEvent.click(button);
    expect(await screen.findByRole("button", { name: "Reloading…" })).toBeDisabled();
    await act(async () => release({ data: { admin: JO } }));
    await waitFor(() => expect(within(panel()).getByText("jo_admin")).toBeInTheDocument());
  });

  it("when the Reload button's read fails again it says so, and the button is back", async () => {
    mockAdminReadFails = true;
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    fireEvent.click(await screen.findByRole("button", { name: "Reload admin account" }));
    expect(
      await screen.findByText(
        "Still couldn't load the admin account. Check your connection and try again.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload admin account" })).toBeEnabled();
  });

  it("a reload answered after the route moved to another business is dropped", async () => {
    mockAdminReadFails = true;
    const view = render(<TenantDetailPage />);
    await gotoTab("Business details");
    const button = await screen.findByRole("button", { name: "Reload admin account" });
    let release: (v: { data: unknown }) => void = () => {};
    mockHeldAdminRead = new Promise((res) => (release = res));
    fireEvent.click(button);
    mockAdminReadFails = false;
    mockAdmin = null;
    mockRouteId = "tenant-2";
    view.rerender(<TenantDetailPage />);
    await waitFor(() => expect(screen.queryByText("Loading the admin account…")).toBeNull());
    await act(async () => release({ data: { admin: JO } }));
    expect(screen.queryByText("jo_admin")).toBeNull();
  });

  it("a reset answered with no admin re-reads quietly, so the panel and the card agree", async () => {
    mockAdmin = JO;
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    await within(panel()).findByText("jo_admin");
    (superAdminClient.post as unknown as jest.Mock).mockImplementationOnce(() => {
      mockAdmin = null; // what the server now holds
      return Promise.reject({ response: { status: 404, data: { code: "NO_TENANT_ADMIN" } } });
    });
    fireEvent.click(screen.getByRole("button", { name: "Reset admin password" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    await within(panel()).findByText("No admin account found");
    expect(adminGets()).toHaveLength(2);
    expect(screen.getByText(/Use Create admin account above/)).toBeInTheDocument();
  });

  it("the panel shows the no-email word, not the placeholder address, and the row wraps at 390 px", async () => {
    mockAdmin = { ...JO, email: "jo@placeholder.local" };
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    const value = await within(panel()).findByText("No email");
    expect(within(panel()).queryByText(/placeholder\.local/)).toBeNull();
    expect(value.closest("dd")).toHaveClass("min-w-0", "break-all", "text-right");
    expect(value.closest("dd")?.parentElement).toHaveClass("gap-3", "items-start");
  });

  it("picking a second admin in the card shows that admin in the panel; Sign in as admin stays on the first", async () => {
    mockAdmin = JO;
    mockAdmins = [JO, SAM];
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    expect(await within(panel()).findByText("jo_admin")).toBeInTheDocument();
    fireEvent.change(await screen.findByLabelText("Admin"), { target: { value: "u-2" } });
    expect(within(panel()).getByText("sam_admin")).toBeInTheDocument();
    expect(within(panel()).queryByText("jo_admin")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in as admin" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in as admin for Acme (acme)?" });
    expect(within(dialog).getByText("jo_admin")).toBeInTheDocument();
  });

  it("W-2465: the picked admin resets when the route moves to another business", async () => {
    mockAdmin = JO;
    mockAdmins = [JO, SAM];
    const view = render(<TenantDetailPage />);
    await gotoTab("Business details");
    await within(panel()).findByText("jo_admin");
    fireEvent.change(await screen.findByLabelText("Admin"), { target: { value: "u-2" } });
    expect(within(panel()).getByText("sam_admin")).toBeInTheDocument();
    // Business B holds an admin with the same id the card picked on A: a kept pick would show it.
    const OTHER_DEFAULT = { ...JO, username: "default_b", email: "b1@acme.test" };
    const OTHER_SECOND = { ...SAM, username: "second_b", email: "b2@acme.test" };
    mockAdmin = OTHER_DEFAULT;
    mockAdmins = [OTHER_DEFAULT, OTHER_SECOND];
    mockRouteId = "tenant-2";
    view.rerender(<TenantDetailPage />);
    // W-2967: the next business is a fresh page, on the tab its URL names (none in this mock).
    await gotoTab("Business details");
    expect(await within(panel()).findByText("default_b")).toBeInTheDocument();
    expect(within(panel()).queryByText("second_b")).toBeNull();
    expect(screen.getByLabelText("Admin")).toHaveValue("u-1");
  });

  it("W-2465: the Create admin buttons are 44 px tall", async () => {
    render(<TenantDetailPage />);
    await gotoTab("Business details");
    const open = await screen.findByRole("button", { name: "Create admin account" });
    expect(open).toHaveClass("!min-h-[44px]");
    fireEvent.click(open);
    expect(screen.getByRole("button", { name: "Create admin" })).toHaveClass("!min-h-[44px]");
    expect(within(panel()).getByRole("button", { name: "Cancel" })).toHaveClass("!min-h-[44px]");
    expect(screen.getByLabelText("Username")).toHaveClass("!min-h-[44px]");
    expect(screen.getByLabelText("Email")).toHaveClass("!min-h-[44px]");
  });
});

// R49 / T49: the tenant page's plan change asks for the reason after Confirm in the preview, and sends it.
describe("R49: the tenant page plan change needs a reason", () => {
  const patchCalls = () => (superAdminClient.patch as jest.Mock).mock.calls;

  async function confirmPlanPreview() {
    tenantOverrides = { plan: "STARTER", planKey: "STARTER" };
    mockPreview.mockResolvedValue(previewFixture({ planKey: "GROWTH" }));
    await gotoBillingTab();
    const select = (await screen.findByRole("combobox", { name: "New plan" })) as HTMLSelectElement;
    await waitFor(() => expect(optionValues(select)).toContain("GROWTH"));
    fireEvent.change(select, { target: { value: "GROWTH" } });
    fireEvent.click(screen.getByRole("button", { name: "Change plan" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    return (await screen.findByLabelText("Why is this business moving?")) as HTMLTextAreaElement;
  }

  it("Confirm in the preview opens the reason dialog and sends nothing yet", async () => {
    await confirmPlanPreview();
    expect(patchCalls()).toEqual([]);
  });

  it("SA-1100 §2: the dialog is the red confirm, names the business and keeps focus on the reason", async () => {
    const reason = await confirmPlanPreview();
    const dialog = screen.getByRole("dialog", { name: "Move Acme to Growth?" });
    const submit = within(dialog).getByRole("button", { name: "Change plan" });
    expect(submit.className).toContain("bg-red-600");
    expect(submit.className).toContain("hover:bg-red-500");
    expect(submit.className).not.toContain("bg-indigo-600");
    expect(reason).toHaveFocus();
  });

  it("an empty reason blocks the call and shows the message under the field", async () => {
    const reason = await confirmPlanPreview();
    const dialog = screen.getByRole("dialog", { name: /^Move Acme to / });
    fireEvent.click(within(dialog).getByRole("button", { name: "Change plan" }));
    expect(
      await screen.findByText("Say why this business is moving (3 to 500 characters)."),
    ).toBeInTheDocument();
    expect(reason).toHaveFocus();
    expect(patchCalls()).toEqual([]);
  });

  it("a valid reason is sent with the plan, once", async () => {
    const reason = await confirmPlanPreview();
    fireEvent.change(reason, { target: { value: "Customer asked for more routes" } });
    const dialog = screen.getByRole("dialog", { name: /^Move Acme to / });
    fireEvent.click(within(dialog).getByRole("button", { name: "Change plan" }));
    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    expect(patchCalls()[0]).toEqual([
      `/platform-admin/tenants/${TENANT_ID}/plan`,
      { plan: "GROWTH", reason: "Customer asked for more routes" },
    ]);
  });

  it.each([
    [{ notice: "sent" }, "Plan changed to Growth. The business was emailed its new price."],
    [
      { notice: "failed", plan: "STARTER" },
      "Plan changed to Growth. The email could not be sent. Save again to resend it.",
    ],
    [
      { notice: "failed", plan: "GROWTH" }, // moved at once: this page no longer offers Growth
      "Plan changed to Growth. The email could not be sent. Save the same plan again from the Tenants list to resend it.",
    ],
    [
      { notice: "no_recipients" },
      "Plan changed to Growth. No email was sent: the business has no active admin.",
    ],
    [
      { notice: "test_business", plan: "STARTER" },
      "Plan changed to Growth. Not sent. Test businesses don't send email.",
    ],
    [{ notice: "none" }, "Plan changed to Growth."],
    [{ notice: "skipped" }, "Plan changed to Growth."],
    [{}, "Plan changed to Growth."],
  ])("W-3090: the confirmation says what happened with the mail (%j)", async (data, said) => {
    const reason = await confirmPlanPreview();
    (superAdminClient.patch as jest.Mock).mockResolvedValueOnce({ data });
    fireEvent.change(reason, { target: { value: "Customer asked for more routes" } });
    const dialog = screen.getByRole("dialog", { name: /^Move Acme to / });
    fireEvent.click(within(dialog).getByRole("button", { name: "Change plan" }));
    expect((await screen.findByText(/^Plan changed to/)).textContent).toBe(said);
  });

  it("Cancel in the reason dialog sends nothing", async () => {
    await confirmPlanPreview();
    const dialog = screen.getByRole("dialog", { name: /^Move Acme to / });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByLabelText("Why is this business moving?")).toBeNull());
    expect(patchCalls()).toEqual([]);
  });
});

// R33 (SA-1106 A-1): the owner's 30-row keep-move-remove list is this table. Every KEEP or MOVE row is reachable on
// its named tab, row 26 (Logo Key) is gone and the logo shows as a picture, row 14 (Delete) sits alone at the
// bottom of Business details, and the six old tab names are replaced by five. A row missing here is red.
describe("R33: every row of the owner's list has a home", () => {
  const FULL = () => {
    tenantOverrides = {
      status: "SUSPENDED",
      primaryColor: "#112233",
      logoKey: "tenants/acme/logo.png",
      addressLine1: "1 Main St",
      trialEndsAt: "2099-01-01T00:00:00.000Z",
      estMrrUsd: 249,
      orders30d: 7,
      counts: { users: 3, customers: 4, orders: 5, drivers: 2, routes: 6, customerLinks: 9 },
      subscription: {
        currentPlan: "GROWTH",
        periodStart: "2026-10-01T00:00:00.000Z",
        periodEnd: "2026-11-01T00:00:00.000Z",
        cancelAtPeriodEnd: false,
        stripeCustomerId: "cus_123",
        externalPayment: false,
      },
    };
    mockAdmin = {
      id: "u-1",
      username: "acme_admin",
      email: "a@acme.test",
      status: "ACTIVE",
      createdAt: "2026-01-01T00:00:00.000Z",
      forcePasswordChange: false,
    };
  };
  const TAB_NAMES = ["Overview", "Setup", "Plan & billing", "Business details", "History"];

  it("row 30: the five tab names, and none of the six old ones", async () => {
    FULL();
    render(<TenantDetailPage />);
    await screen.findByTestId("tenant-header-actions");
    for (const n of TAB_NAMES) expect(screen.getByRole("button", { name: n })).toBeInTheDocument();
    for (const old of ["Billing & subscription", "Features", "Configuration", "Audit log"]) {
      expect(screen.queryByRole("button", { name: old })).toBeNull();
    }
    expect(screen.queryByRole("button", { name: "Configuration snapshots" })).toBeNull();
  });

  it("rows 1, 9, 10: the name, status, plan and the two daily actions show on every tab", async () => {
    FULL();
    render(<TenantDetailPage />);
    for (const n of TAB_NAMES) {
      fireEvent.click(await screen.findByRole("button", { name: n }));
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Acme");
      const bar = screen.getByTestId("tenant-header-actions");
      expect(within(bar).getByRole("button", { name: "Reactivate" })).toBeInTheDocument();
      expect(within(bar).getByRole("button", { name: "Sign in as admin" })).toBeInTheDocument();
    }
  });

  it("rows 2-5, 15: Overview has readiness, one row of numbers (Users once), the facts and recent changes", async () => {
    FULL();
    render(<TenantDetailPage />);
    await screen.findByRole("heading", { name: "Ready to take a sale?" });
    const numbers = screen.getByTestId("overview-numbers");
    for (const label of [
      "Est. MRR",
      "Orders, 30d",
      "Users",
      "Customers",
      "Orders",
      "Drivers",
      "Routes",
    ]) {
      expect(within(numbers).getAllByText(label)).toHaveLength(1);
    }
    const info = screen.getByRole("heading", { name: "Business info" }).closest("div.rounded-xl")!;
    for (const label of ["Slug", "Business Name", "Plan", "Status", "Created", "Trial Ends"]) {
      expect(within(info as HTMLElement).getByText(label)).toBeInTheDocument();
    }
    // Rows 6 and 7 are not here any more.
    for (const label of ["Brand color", "Linked buyers", "Next renewal", "Payment method"]) {
      expect(within(info as HTMLElement).queryByText(label)).toBeNull();
    }
    expect(screen.queryByText("Quick actions")).toBeNull();
    expect(screen.getByRole("link", { name: "View all" })).toHaveAttribute(
      "href",
      `/admin/tenants/${TENANT_ID}?tab=history`,
    );
  });

  it("rows 7, 11, 12, 16-20: Plan & billing has the plan, change, trial, renewal, payment, Stripe, activation, pricing", async () => {
    FULL();
    await gotoBillingTab();
    expect(await screen.findByRole("heading", { name: "Current plan" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "New plan" })).toBeInTheDocument(); // 11
    expect(screen.getByRole("button", { name: "Extend trial" })).toBeInTheDocument(); // 12
    expect(screen.getByRole("heading", { name: "Subscription" })).toBeInTheDocument(); // 17
    expect(screen.getByText("Next renewal")).toBeInTheDocument(); // 7
    expect(screen.getByText("Payment method", { selector: "dt" })).toBeInTheDocument(); // 7
    expect(screen.getByRole("heading", { name: "Manual activation" })).toBeInTheDocument(); // 18
    expect(screen.getByRole("heading", { name: "Stripe actions" })).toBeInTheDocument(); // 19
    expect(screen.getByRole("heading", { name: /Pricing/ })).toBeInTheDocument(); // 20
    // Row 17: the Stripe number is under "More details", not on the card face.
    const more = screen.getByText("More details").closest("details")!;
    expect(more).toHaveTextContent("cus_123");
  });

  it("rows 21-24: Setup has the setup and the profile picker (Settings) and the feature rows with their exceptions (Features), with no Advanced fold", async () => {
    FULL();
    await gotoSetupTab();
    expect(await screen.findByText("Current setup")).toBeInTheDocument(); // 21
    expect(screen.getAllByText("What this business does").length).toBeGreaterThan(0); // 22
    fireEvent.click(screen.getByRole("button", { name: /^Features/ })); // 23: the rows, in place of the console
    expect(await screen.findByRole("switch", { name: "Routes and drivers" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Exceptions/ })).toBeInTheDocument(); // 24: overrides, as a filter
    expect(screen.queryByRole("button", { name: /^Advanced/ })).toBeNull();
  });

  it("rows 6, 8, 13, 25-27: Business details has the look, buyers, admin, reset and address", async () => {
    FULL();
    render(<TenantDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Business details" }));
    expect(await screen.findByText("Primary Color")).toBeInTheDocument(); // 25
    expect(screen.getByText("#112233")).toBeInTheDocument(); // 6
    expect(screen.getByText("Linked buyers")).toBeInTheDocument(); // 6
    expect(await screen.findByText("acme_admin")).toBeInTheDocument(); // 8
    expect(screen.getByRole("button", { name: "Reset admin password" })).toBeInTheDocument(); // 13
    expect(screen.getByLabelText("Street")).toHaveValue("1 Main St"); // 27
    expect(screen.getByLabelText("Phone")).toBeInTheDocument(); // 27
  });

  it("row 26: the Logo Key is gone and the logo shows as a picture", async () => {
    FULL();
    render(<TenantDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Business details" }));
    const img = await screen.findByRole("img", { name: /logo/i });
    expect(img).toHaveAttribute("src", expect.stringMatching(/\/public\/tenants\/acme\/logo$/));
    expect(screen.queryByText("Logo Key")).toBeNull();
    // Not even inside a longer line: the storage key never reaches the screen in any element.
    expect(document.body.textContent).not.toContain("tenants/acme/logo.png");
    expect(document.body.textContent).not.toMatch(/Logo Key/i);
  });

  it("row 26: a logo that fails to load falls back to the placeholder and says so", async () => {
    FULL();
    render(<TenantDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Business details" }));
    fireEvent.error(await screen.findByRole("img", { name: /logo/i }));
    expect(screen.queryByRole("img", { name: /logo/i })).toBeNull();
    expect(screen.getByText("The logo could not be loaded.")).toBeInTheDocument();
  });

  it("row 7: the payment method reads in plain words, never the stored code", async () => {
    FULL();
    tenantOverrides = {
      ...tenantOverrides,
      subscription: {
        ...(tenantOverrides.subscription as object),
        externalPayment: true,
        externalPaymentMethod: "BANK_TRANSFER",
      },
    };
    await gotoBillingTab();
    const dt = await screen.findByText("Payment method", { selector: "dt" });
    expect(dt.parentElement).not.toHaveTextContent("BANK_TRANSFER");
    expect(dt.parentElement).toHaveTextContent(/Bank transfer/i);
  });

  it("row 14: Delete sits alone, in red, at the very bottom of Business details", async () => {
    FULL();
    render(<TenantDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Business details" }));
    const del = await screen.findByRole("button", { name: "Delete business" });
    const zone = screen.getByTestId("delete-zone");
    expect(within(zone).getAllByRole("button")).toEqual([del]); // alone
    expect(del.className).toContain("text-red-400");
    expect(zone.parentElement!.lastElementChild).toBe(zone); // the last block on the tab
    // And nowhere else.
    for (const n of ["Overview", "Setup", "Plan & billing", "History"]) {
      fireEvent.click(screen.getByRole("button", { name: n }));
      expect(screen.queryByRole("button", { name: "Delete business" })).toBeNull();
    }
  });

  it("rows 28, 29: History has the audit log and the saved setups", async () => {
    FULL();
    render(<TenantDetailPage />);
    fireEvent.click(await screen.findByRole("button", { name: "History" }));
    expect(
      await screen.findByRole("heading", { name: "Configuration snapshots" }),
    ).toBeInTheDocument(); // 28
    expect(screen.getByRole("heading", { name: "Audit log" })).toBeInTheDocument(); // 29
    expect(
      await screen.findByText("Internal counter pickup records are not listed here."),
    ).toBeInTheDocument(); // W-2006
  });
});

// W-2967: recording a payment must not move the business back to the package the page opened with.
describe("W-2967: Manual activation never sends a package nobody picked", () => {
  const client = () =>
    superAdminClient as unknown as { get: jest.Mock; post: jest.Mock; patch: jest.Mock };
  const planSelect = () => screen.getByRole("combobox", { name: "Plan" }) as HTMLSelectElement;
  const field = (name: string) => screen.getByRole("combobox", { name }) as HTMLSelectElement;
  const reference = () =>
    screen.getByLabelText("Transaction / confirmation reference") as HTMLInputElement;
  const submit = () => screen.getByRole("button", { name: "Activate subscription" });
  const posted = () =>
    client().post.mock.calls.filter(([u]) => /activate-subscription$/.test(String(u)));
  const eventReads = () =>
    client().get.mock.calls.filter(([u]) => /billing-events$/.test(String(u))).length;
  const paid = { plan: "GROWTH", periodEnd: "2027-01-25T00:00:00.000Z" };

  async function open(overrides: Record<string, unknown> = {}) {
    tenantOverrides = { plan: "STARTER", planKey: "STARTER", ...overrides };
    await gotoBillingTab();
    await screen.findByRole("combobox", { name: "Plan" });
    await waitFor(() => expect(optionValues(planSelect())).toContain("GROWTH"));
  }

  /** The "Current plan" card moves the business, through its preview and reason dialog. */
  async function moveTo(planKey: string) {
    mockPreview.mockResolvedValue(previewFixture({ planKey }));
    client().patch.mockImplementationOnce(() => {
      tenantOverrides = { ...tenantOverrides, plan: planKey, planKey };
      return Promise.resolve({ data: {} });
    });
    fireEvent.change(screen.getByRole("combobox", { name: "New plan" }), {
      target: { value: planKey },
    });
    fireEvent.click(screen.getByRole("button", { name: "Change plan" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    fireEvent.change(await screen.findByLabelText("Why is this business moving?"), {
      target: { value: "Customer asked for more routes" },
    });
    const dialog = screen.getByRole("dialog", { name: /^Move Acme to / });
    fireEvent.click(within(dialog).getByRole("button", { name: "Change plan" }));
    await screen.findByText(/Plan changed to/);
  }

  function typeAll() {
    fireEvent.change(reference(), { target: { value: "REF-1" } });
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "note" } });
    fireEvent.change(field("Payment method"), { target: { value: "CHECK" } });
    fireEvent.change(field("Billing period"), { target: { value: "365" } });
  }

  it("a moved package shows in the select, is not posted, and what was typed stays", async () => {
    await open();
    typeAll();
    await moveTo("GROWTH");

    await waitFor(() => expect(planSelect().value).toBe("GROWTH"));
    fireEvent.click(submit());
    await waitFor(() => expect(posted()).toHaveLength(1));
    expect(posted()[0][1]).toEqual({
      paymentMethod: "CHECK",
      paymentRef: "REF-1",
      billingPeriodDays: 365,
      notes: "note",
    });
    expect(posted()[0][1].plan).toBeUndefined();
  });

  it("a hand-picked package is posted; the current one picked again keeps its price (W-2978)", async () => {
    await open();
    client().post.mockResolvedValue({ data: paid });
    fireEvent.change(planSelect(), { target: { value: "SCALE" } });
    fireEvent.click(submit());
    await waitFor(() => expect(posted()).toHaveLength(1));
    expect(posted()[0][1].plan).toBe("SCALE");

    // The pick belongs to that one payment (W-2978).
    await waitFor(() => expect(planSelect().value).toBe("STARTER"));
    fireEvent.click(submit());
    await waitFor(() => expect(posted()).toHaveLength(2));
    expect(posted()[1][1].plan).toBeUndefined();
    expect(posted()[1][1].keepPackage).toBeUndefined();

    await waitFor(() => expect(submit()).toBeEnabled());
    fireEvent.change(planSelect(), { target: { value: "SCALE" } });
    fireEvent.change(planSelect(), { target: { value: "STARTER" } });
    fireEvent.click(submit());
    await waitFor(() => expect(posted()).toHaveLength(3));
    expect(posted()[2][1].plan).toBeUndefined();
    expect(posted()[2][1].keepPackage).toBe(true);
  });

  it("a repeated payment says it was not recorded again (W-2978)", async () => {
    await open();
    client().post.mockResolvedValue({ data: { ...paid, repeated: true } });
    fireEvent.click(submit());
    expect(await screen.findByText(/already recorded/)).toHaveTextContent(
      "This payment was already recorded, so it wasn't recorded again. To record another one, enter a different reference.",
    );
    expect(screen.queryByText(/Subscription activated/)).not.toBeInTheDocument();
  });

  describe("W-3061: a payment recorded before the paid time ends", () => {
    const PRICING = {
      resolvable: true,
      planKey: "STARTER",
      planName: "Starter",
      monthly: 79,
      annual: 790,
      source: "catalog",
      currency: "usd",
      override: { monthly: null, annual: null },
      subscription: { stripeSubId: null, status: "none", periodEnd: null, billingInterval: null },
    };
    const day = (d: string) => `${new Date().getFullYear()}-${d}T15:00:00.000Z`;
    const hand = (id: string, date: string, days: number) => ({
      lastPaymentId: id,
      last: { id, recordedAt: day(date), days },
      refused: null as string | null,
      covers: {
        30: {
          add: { windowStart: day("06-20"), windowEnd: day("07-20"), openAfter: [] as unknown[] },
          replace: { windowStart: day("01-20"), windowEnd: day("02-19"), openAfter: [] },
        },
      },
    });
    const pricing = { ...PRICING, handPayments: hand("m1", "01-10", 365) };
    const tick = () => screen.getByRole("checkbox", { name: /^This replaces/ });
    const post = (n: number) => posted()[n][1];

    it("shows the days it covers, and with the tick the days in the old one's place", async () => {
      mockFetchPricing.mockResolvedValue(pricing);
      await open();
      expect(await screen.findByText(/^Covers June 20 to July 20\. After/)).toBeInTheDocument();
      expect(tick()).toHaveAccessibleName(
        "This replaces the payment recorded January 10 (365 days)",
      );
      fireEvent.click(tick());
      expect(screen.getByText(/^Covers January 20 to February 19\. After/)).toBeInTheDocument();

      client().post.mockResolvedValue({ data: paid });
      fireEvent.click(submit());
      await waitFor(() => expect(posted()).toHaveLength(1));
      expect(post(0)).toMatchObject({ lastPaymentId: "m1", replaceLast: true });
      await waitFor(() => expect(tick()).not.toBeChecked());
    });

    it("the last payment was voided: the tick offers the one before it, with its days", async () => {
      const voided = { ...hand("m1", "01-10", 90), lastPaymentId: "m2" };
      mockFetchPricing.mockResolvedValue({ ...PRICING, handPayments: voided });
      await open();
      await screen.findByText(/^Covers June 20/);
      client().post.mockResolvedValue({ data: paid });
      fireEvent.click(submit());
      await waitFor(() => expect(posted()).toHaveLength(1));
      expect(post(0).lastPaymentId).toBe("m2");

      fireEvent.click(tick());
      expect(tick()).toHaveAccessibleName(
        "This replaces the payment recorded January 10 (90 days)",
      );
      expect(screen.getByText(/^Covers January 20 to February 19\./)).toBeInTheDocument();
      fireEvent.click(submit());
      await waitFor(() => expect(posted()).toHaveLength(2));
      expect(post(1)).toMatchObject({ lastPaymentId: "m1", replaceLast: true });
    });

    it("keeps sending the payment it opened with; already recorded offers another one", async () => {
      mockFetchPricing.mockResolvedValue(pricing);
      await open();
      await screen.findByText(/^Covers/);
      mockFetchPricing.mockResolvedValue({ ...PRICING, handPayments: hand("m2", "01-12", 30) });
      client().post.mockResolvedValueOnce({ data: paid });
      fireEvent.click(submit());
      await screen.findByRole("checkbox", { name: /January 12 \(30 days\)/ });

      const repeat = { ...paid, repeated: true, recordedAt: day("01-12"), lastPaymentId: "m2" };
      client().post.mockResolvedValueOnce({ data: repeat });
      fireEvent.click(submit());
      expect(await screen.findByText(/already recorded on January 12 \(30 days\)/)).toBeVisible();
      expect(post(1).lastPaymentId).toBe("m1");

      client().post.mockResolvedValueOnce({ data: paid });
      fireEvent.click(tick()); // another one is added, also with the box ticked since
      fireEvent.click(screen.getByRole("button", { name: "Record another one" }));
      await waitFor(() => expect(posted()).toHaveLength(3));
      expect(post(2)).toMatchObject({ lastPaymentId: "m2", billingPeriodDays: 30 });
      expect(post(2).replaceLast).toBeUndefined();
      expect(await screen.findByText(/Subscription activated/)).toBeVisible();
      expect(screen.queryByRole("button", { name: "Record another one" })).toBeNull();
    });

    it("a tick stays on the payment it named; when that changed, both are shown and the tick goes", async () => {
      mockFetchPricing.mockResolvedValue(pricing);
      await open();
      await screen.findByText(/^Covers/);
      fireEvent.change(reference(), { target: { value: "CHQ-1" } });
      fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "paid at the door" } });
      fireEvent.change(field("Payment method"), { target: { value: "CHECK" } });
      fireEvent.click(tick());
      mockFetchPricing.mockResolvedValue({ ...PRICING, handPayments: hand("m3", "01-12", 30) });
      await act(async () => {
        fireEvent.focus(window);
      });
      expect(tick()).toHaveAccessibleName(/January 10 \(365 days\)/);
      expect(screen.queryByText(/^Covers/)).toBeNull(); // the days it has now are the other payment's
      // one more is recorded elsewhere before this one is sent: the page reads it after the refusal
      mockFetchPricing.mockResolvedValue({ ...PRICING, handPayments: hand("m4", "01-13", 30) });
      client().post.mockRejectedValueOnce({
        response: {
          status: 409,
          data: {
            code: "ACTIVATION_LAST_PAYMENT_CHANGED",
            seen: { recordedAt: day("01-10"), days: 365 },
            last: { recordedAt: day("01-13"), days: 30 },
          },
        },
      });
      fireEvent.click(submit());
      expect(await screen.findByText(/^Nothing was recorded/)).toHaveTextContent(
        "Nothing was recorded: the last payment changed after you opened this page. This page had the payment recorded January 10 (365 days). The last one is now the payment recorded January 13 (30 days). Check it, then record yours again.",
      );
      expect(post(0)).toMatchObject({ lastPaymentId: "m1", replaceLast: true });
      await waitFor(() => expect(tick()).toHaveAccessibleName(/January 13 \(30 days\)/));
      expect(tick()).not.toBeChecked();

      // the page has read the payments again and kept what was typed
      fireEvent.click(tick());
      fireEvent.click(submit());
      await waitFor(() => expect(posted()).toHaveLength(2));
      expect(post(1)).toMatchObject({
        paymentRef: "CHQ-1",
        notes: "paid at the door",
        paymentMethod: "CHECK",
        lastPaymentId: "m4",
        replaceLast: true,
      });
    });

    it("the days in the old payment's place are shown also when they are all past", async () => {
      const past = {
        windowStart: "2025-01-10T15:00:00.000Z",
        windowEnd: "2025-02-09T15:00:00.000Z",
        openAfter: [],
      };
      const covers = { 30: { add: hand("m1", "01-10", 365).covers[30].add, replace: past } };
      mockFetchPricing.mockResolvedValue({
        ...PRICING,
        handPayments: { ...hand("m1", "01-10", 365), covers },
      });
      await open();
      await screen.findByText(/^Covers/);
      fireEvent.click(tick());
      expect(
        screen.getByText(/^Covers January 10, 2025 to February 9, 2025\. After/),
      ).toBeInTheDocument();
    });

    it.each([
      [[], ""],
      [["05"], "Open after this: May. "],
      [["03", "05", "06"], "Open after this: March, May and June. "],
    ])(
      "names every invoice that is open after the payment (%j)",
      async (months: string[], line) => {
        const first = (m: string) => `${new Date().getFullYear()}-${m}-01T12:00:00.000Z`;
        const next = (m: string) => first(`0${+m + 1}`);
        const hands = hand("m1", "01-10", 30);
        hands.covers[30].add = {
          windowStart: first("04"),
          windowEnd: first("05"),
          openAfter: months.map((m) => ({ periodStart: first(m), periodEnd: next(m) })),
        };
        mockFetchPricing.mockResolvedValue({ ...PRICING, handPayments: hands });
        await open();
        expect(await screen.findByText(/^Covers/)).toHaveTextContent(
          `Covers April 1 to April 30. ${line}After`,
        );
      },
    );

    it("an open invoice for a part of a month is named by its days", async () => {
      const hands = hand("m1", "01-10", 30);
      hands.covers[30].add.openAfter = [{ periodStart: day("05-22"), periodEnd: day("06-01") }];
      mockFetchPricing.mockResolvedValue({ ...PRICING, handPayments: hands });
      await open();
      expect(await screen.findByText(/^Covers/)).toHaveTextContent(
        "Covers June 20 to July 20. Open after this: May 22 to May 31. After",
      );
    });

    it("says why nothing can be recorded now, and no days", async () => {
      const refused = "A card checkout is open for this tenant.";
      mockFetchPricing.mockResolvedValue({
        ...PRICING,
        handPayments: { ...hand("m1", "01-10", 30), refused },
      });
      await open();
      expect(await screen.findByText(/^A card checkout is open/)).toBeVisible();
      expect(screen.queryByText(/Covers/)).toBeNull();
    });

    it("no payment recorded yet: no tick, and the page says it saw none", async () => {
      const none = { ...hand("", "01-10", 30), lastPaymentId: null, last: null };
      mockFetchPricing.mockResolvedValue({ ...PRICING, handPayments: none });
      await open();
      await screen.findByText(/^Covers/);
      expect(screen.queryByRole("checkbox", { name: /^This replaces/ })).toBeNull();
      fireEvent.click(submit());
      await waitFor(() => expect(posted()).toHaveLength(1));
      expect(post(0).lastPaymentId).toBeNull();
    });
  });

  it("a pick is dropped when the business moves", async () => {
    await open();
    fireEvent.change(planSelect(), { target: { value: "SCALE" } });
    await moveTo("GROWTH");

    await waitFor(() => expect(planSelect().value).toBe("GROWTH"));
    fireEvent.click(submit());
    await waitFor(() => expect(posted()).toHaveLength(1));
    expect(posted()[0][1].plan).toBeUndefined();
  });

  it("the billing events list is read again after a payment and after a package change", async () => {
    await open();
    await waitFor(() => expect(eventReads()).toBe(1));
    client().post.mockResolvedValueOnce({ data: paid });
    fireEvent.click(submit());
    await waitFor(() => expect(eventReads()).toBe(2));

    await moveTo("GROWTH");
    await waitFor(() => expect(eventReads()).toBe(3));
  });

  it("the billing events list is read again after a status change", async () => {
    await open({ status: "SUSPENDED" });
    await waitFor(() => expect(eventReads()).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Reactivate" }));
    await waitFor(() => expect(eventReads()).toBe(2));
  });

  describe("coming back to the window", () => {
    const focus = () =>
      act(async () => {
        fireEvent.focus(window);
      });

    it("reads the business again: the new package shows, the pick goes, the reference stays", async () => {
      await open();
      typeAll();
      fireEvent.change(planSelect(), { target: { value: "SCALE" } });
      tenantOverrides = { plan: "GROWTH", planKey: "GROWTH" };

      await focus();

      await waitFor(() => expect(planSelect().value).toBe("GROWTH"));
      expect(reference().value).toBe("REF-1");
      expect(field("Billing period").value).toBe("365");
    });

    it("a failed read changes nothing", async () => {
      await open();
      typeAll();
      mockTenantReadFails = true;
      const reads = () =>
        client().get.mock.calls.filter(([u]) => String(u).endsWith(`/tenants/${TENANT_ID}`)).length;
      const before = reads();

      await focus();

      expect(reads()).toBe(before + 1);
      expect(reference().value).toBe("REF-1");
      expect(planSelect().value).toBe("STARTER");
      expect(screen.queryByText(/Failed to load tenant/)).not.toBeInTheDocument();
      expect(screen.queryByText("Loading tenant…")).not.toBeInTheDocument();
    });
  });

  describe("the line above the button says what will hold after the payment", () => {
    const pricing = (over: Record<string, unknown> = {}) => ({
      resolvable: true,
      planKey: "STARTER",
      planName: "Starter",
      monthly: 79,
      annual: 790,
      source: "catalog",
      currency: "usd",
      override: { monthly: null, annual: null },
      subscription: { stripeSubId: null, status: "none", periodEnd: null, billingInterval: null },
      ...over,
    });
    const line = () => screen.getByText(/^After this payment:/);
    const reads = (first: unknown) => {
      mockFetchPricing.mockResolvedValueOnce(first);
    };

    beforeEach(() => {
      const catalog = v11Catalog();
      const published: Record<string, string | null> = {
        STARTER: "99",
        GROWTH: "299",
        SCALE: "599",
        ENTERPRISE: null,
      };
      mockFetchPlanCatalog.mockResolvedValue({
        ...catalog,
        plans: catalog.plans.map((p) => ({ ...p, monthlyPrice: published[p.planKey] })),
      });
    });

    it("untouched: the business's own price; picked: that package's published price", async () => {
      reads(pricing());
      await open();
      await waitFor(() =>
        expect(line()).toHaveTextContent("After this payment: Starter, $79.00 a month."),
      );
      expect(submit()).toHaveAttribute("aria-describedby", line().id);

      fireEvent.change(planSelect(), { target: { value: "SCALE" } });
      expect(line()).toHaveTextContent("After this payment: Scale, $599.00 a month.");
    });

    it("a special price holds, for a picked package too", async () => {
      reads(pricing({ monthly: 55, source: "override", override: { monthly: 55, annual: null } }));
      await open();
      await waitFor(() =>
        expect(line()).toHaveTextContent("After this payment: Starter, $55.00 a month."),
      );
      fireEvent.change(planSelect(), { target: { value: "SCALE" } });
      expect(line()).toHaveTextContent("After this payment: Scale, $55.00 a month.");
    });

    it("a price kept for one package holds on that package alone (W-3058)", async () => {
      reads(pricing({ setAside: { planKey: "GROWTH", monthly: 55, annual: null } }));
      await open();
      await waitFor(() =>
        expect(line()).toHaveTextContent("After this payment: Starter, $79.00 a month."),
      );
      fireEvent.change(planSelect(), { target: { value: "GROWTH" } });
      expect(line()).toHaveTextContent("After this payment: Growth, $55.00 a month.");
      fireEvent.change(planSelect(), { target: { value: "SCALE" } });
      expect(line()).toHaveTextContent("After this payment: Scale, $599.00 a month.");
      // no list price there: the server takes the kept price along
      fireEvent.change(planSelect(), { target: { value: "ENTERPRISE" } });
      expect(line()).toHaveTextContent("After this payment: Enterprise, $55.00 a month.");
    });

    it("right after a move, before the price is read again: the package with no amount", async () => {
      reads(pricing());
      await open();
      await waitFor(() => expect(line()).toHaveTextContent("$79.00"));
      await moveTo("GROWTH");
      await waitFor(() => expect(line()).toHaveTextContent(/^After this payment: Growth\.$/));
    });

    it("price not read yet: the package with no amount", async () => {
      await open();
      expect(line()).toHaveTextContent(/^After this payment: Starter\.$/);
    });

    it("no price can be found: says so", async () => {
      reads(pricing());
      await open();
      await waitFor(() => expect(line()).toHaveTextContent("$79.00"));
      fireEvent.change(planSelect(), { target: { value: "ENTERPRISE" } });
      expect(line()).toHaveTextContent("After this payment: Enterprise. No monthly price is set.");
    });

    it("a price that can't be resolved: no amount, never the newest list's price", async () => {
      reads(pricing({ resolvable: false, planKey: null, monthly: null }));
      await open();
      expect(line()).toHaveTextContent(/^After this payment: Starter\.$/);
      fireEvent.change(planSelect(), { target: { value: "SCALE" } });
      await waitFor(() => expect(line()).toHaveTextContent("$599.00")); // both reads are in
    });

    // W-2978: noon UTC, so the calendar day is the same in every US zone.
    const moving = (effectiveAt: string, monthly: number | null = 99) =>
      pricing({ scheduled: { planKey: "GROWTH", monthly, effectiveAt } });

    it.each([
      [
        "a move still to come",
        "2099-01-23T12:00:00.000Z",
        99,
        "After this payment: Starter until January 23, 2099, then Growth, $99.00 a month.",
      ],
      [
        "a date already passed",
        "2020-01-23T12:00:00.000Z",
        99,
        "After this payment: Growth, $99.00 a month.",
      ],
      [
        "no price for the move",
        "2099-01-23T12:00:00.000Z",
        null,
        "After this payment: Starter until January 23, 2099, then Growth.",
      ],
      ["passed, no price", "2020-01-23T12:00:00.000Z", null, "After this payment: Growth."],
    ])("%s", async (_n, at, monthly, text) => {
      reads(moving(at, monthly));
      await open();
      await waitFor(() => expect(line().textContent).toBe(text));
    });

    it("a package picked by hand cancels the move, so the line names only it", async () => {
      reads(moving("2099-01-23T12:00:00.000Z"));
      await open();
      await waitFor(() => expect(line()).toHaveTextContent("until January 23"));
      fireEvent.change(planSelect(), { target: { value: "SCALE" } });
      expect(line().textContent).toBe("After this payment: Scale, $599.00 a month.");
      // Its own package, picked: no move, and still its own price ($79), not the newest list's.
      fireEvent.change(planSelect(), { target: { value: "STARTER" } });
      expect(line().textContent).toBe("After this payment: Starter, $79.00 a month.");
    });

    it("the newest list is read again with the business: a picked package shows its new price", async () => {
      reads(pricing());
      await open();
      await waitFor(() => expect(line()).toHaveTextContent("$79.00"));
      fireEvent.change(planSelect(), { target: { value: "SCALE" } });
      expect(line()).toHaveTextContent("$599.00");
      const catalog = v11Catalog();
      mockFetchPlanCatalog.mockResolvedValue({
        ...catalog,
        plans: catalog.plans.map((p) => ({ ...p, monthlyPrice: "649" })),
      });
      reads(pricing());
      await act(async () => {
        fireEvent.focus(window);
      });
      await waitFor(() => expect(line()).toHaveTextContent("Scale, $649.00 a month."));
    });
  });
});

describe("W-2967: going from one business to another shows nothing of the first", () => {
  const other = () => {
    mockRouteId = "tenant-2";
    tenantOverrides = { id: "tenant-2", name: "Beta Co", businessName: "Beta Co", slug: "qa-beta" };
  };
  const names = () => screen.getByRole("heading", { level: 1 }).textContent;

  it("a late answer for the first business never shows on the second", async () => {
    let answer!: (v: { data: unknown }) => void;
    mockHeldTenantRead = new Promise((resolve) => (answer = resolve));
    const first = tenantFixture();
    const view = render(<TenantDetailPage />);
    other();
    view.rerender(<TenantDetailPage />);
    await screen.findByRole("heading", { level: 1, name: "Beta Co" });

    await act(async () => answer({ data: first }));

    expect(names()).toBe("Beta Co");
  });

  it("the first business's message does not stay", async () => {
    tenantOverrides = { status: "SUSPENDED" };
    const view = render(<TenantDetailPage />);
    await screen.findByTestId("tenant-header-actions");
    fireEvent.click(screen.getByRole("button", { name: "Reactivate" }));
    await screen.findByText(/Status changed to/);
    other();
    view.rerender(<TenantDetailPage />);
    await screen.findByRole("heading", { level: 1, name: "Beta Co" });

    expect(screen.queryByText(/Status changed to/)).not.toBeInTheDocument();
  });

  it("the first business's load error does not stay", async () => {
    mockTenantReadFails = true;
    const view = render(<TenantDetailPage />);
    await screen.findByText("Failed to load tenant");
    mockTenantReadFails = false;
    other();
    view.rerender(<TenantDetailPage />);

    await screen.findByRole("heading", { level: 1, name: "Beta Co" });
    expect(screen.queryByText("Failed to load tenant")).not.toBeInTheDocument();
  });
});
