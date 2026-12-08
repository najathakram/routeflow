import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { PackingSlipButton } from "@/components/PackingSlipButton";

/**
 * I-213: when an invoice or order has no slip, the toast says why and what to do. A business admin
 * gets a link to the Settings control; other staff are told to ask a business admin (never a dead end).
 */
let mockRole = "TENANT_ADMIN";
let mockSkipped: { orderId: string; outcome: string }[] = [
  { orderId: "inv1", outcome: "NOT_CARRIER_ORDER" },
];
const toastSpy = jest.fn();
const push = jest.fn();
jest.mock("next/dist/shared/lib/app-router-context.shared-runtime", () => {
  const R = jest.requireActual("react");
  return { AppRouterContext: R.createContext({ push: (...a: unknown[]) => push(...a) }) };
});
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: toastSpy }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { id: "u1", role: mockRole, tenantSlug: "acme" } }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: async () => ({
      data: { role: mockRole, groups: ["ORDERS"], isAccountAdmin: mockRole === "TENANT_ADMIN" },
    }),
    post: async () => ({ data: { url: null, included: [], skipped: mockSkipped } }),
  },
}));
jest.mock("@/lib/print-pdf-blob", () => ({ printPdfBlob: jest.fn() }));

async function clickAndGetToast() {
  renderWithProviders(<PackingSlipButton invoiceId="inv1" />);
  await userEvent.click(await screen.findByRole("button", { name: /packing slip/i }));
  await waitFor(() => expect(toastSpy).toHaveBeenCalled());
  return toastSpy.mock.calls[0][0];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSkipped = [{ orderId: "inv1", outcome: "NOT_CARRIER_ORDER" }];
});

describe("PackingSlipButton: no slip toast", () => {
  it("a business admin gets a link to the Settings control", async () => {
    mockRole = "TENANT_ADMIN";
    const t = await clickAndGetToast();
    expect(t.title).toBe("No packing slip to print");
    expect(t.action.label).toBe("Turn on packing slips for every order");
    t.action.onClick();
    expect(push).toHaveBeenCalledWith("/settings#packing-slips");
  });

  it("other staff are told to ask a business admin, with no link", async () => {
    mockRole = "OPERATOR";
    const t = await clickAndGetToast();
    expect(t.description).toContain(
      "Ask a business admin to turn on packing slips for every order in Settings.",
    );
    expect(t.action).toBeUndefined();
  });

  it("a cancelled order or void invoice says so and offers no settings link, even to an admin", async () => {
    mockRole = "TENANT_ADMIN";
    mockSkipped = [{ orderId: "inv1", outcome: "NOT_CONFIRMED" }];
    const t = await clickAndGetToast();
    expect(t.description).toMatch(/cancelled|void/i);
    expect(t.description).not.toMatch(/carrier orders only/i);
    expect(t.action).toBeUndefined();
  });

  it("a non-admin on a cancelled order is not told to ask an admin", async () => {
    mockRole = "OPERATOR";
    mockSkipped = [{ orderId: "inv1", outcome: "NOT_CONFIRMED" }];
    const t = await clickAndGetToast();
    expect(t.description).not.toMatch(/ask a business admin/i);
    expect(t.action).toBeUndefined();
  });
});
