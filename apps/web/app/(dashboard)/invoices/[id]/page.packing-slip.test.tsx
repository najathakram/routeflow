import * as React from "react";
import * as fs from "fs";
import * as path from "path";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { PackingSlipButton } from "@/components/PackingSlipButton";

/**
 * IF-6a: the invoice and order detail pages carry a "Packing slip" button. It is shown to admins and to
 * operators holding ORDERS or DISPATCH, and HIDDEN (not disabled) for everyone else. The pages are too
 * large to mount here, so the button is rendered alone and a source pin checks both pages mount it.
 */
let mockRole = "OPERATOR";
let mockGroups: string[] = [];
const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { id: "u1", role: mockRole, tenantSlug: "acme" } }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));
jest.mock("@/lib/print-pdf-blob", () => ({ printPdfBlob: jest.fn() }));

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  mockGet.mockImplementation(async () => ({
    data: { role: mockRole, groups: mockGroups, isAccountAdmin: mockRole !== "OPERATOR" },
  }));
  mockPost.mockImplementation(async () => ({ data: { url: null, included: [], skipped: [] } }));
});

describe("PackingSlipButton", () => {
  it.each([
    ["OPERATOR", ["ORDERS"], true],
    ["OPERATOR", ["DISPATCH"], true],
    ["TENANT_ADMIN", [], true],
    ["OPERATOR", ["FINANCE", "PRICING"], false],
    ["OPERATOR", [], false],
    ["DRIVER", [], false],
  ])(
    "button shown for ORDERS or DISPATCH, hidden for others (%s %j)",
    async (role, groups, shown) => {
      mockRole = role as string;
      mockGroups = groups as string[];
      renderWithProviders(<PackingSlipButton invoiceId="inv1" />);
      await waitFor(() => expect(mockGet).toHaveBeenCalled());
      if (shown) {
        expect(await screen.findByRole("button", { name: /packing slip/i })).toBeEnabled();
      } else {
        await new Promise((r) => setTimeout(r, 0));
        expect(screen.queryByRole("button", { name: /packing slip/i })).toBeNull();
      }
    },
  );

  it("an invoice's button asks for that invoice's slip; an order's for the order", async () => {
    mockRole = "OPERATOR";
    mockGroups = ["ORDERS"];
    const { unmount } = renderWithProviders(<PackingSlipButton invoiceId="inv1" />);
    await userEvent.click(await screen.findByRole("button", { name: /packing slip/i }));
    expect(mockPost).toHaveBeenCalledWith("/orders/packing-slips", { invoiceIds: ["inv1"] });
    unmount();
    renderWithProviders(<PackingSlipButton orderId="o1" />);
    await userEvent.click(await screen.findByRole("button", { name: /packing slip/i }));
    expect(mockPost).toHaveBeenLastCalledWith("/orders/packing-slips", { orderIds: ["o1"] });
  });

  it("both detail pages mount it", () => {
    const read = (p: string) => fs.readFileSync(path.join(__dirname, p), "utf8");
    expect(read("page.tsx")).toMatch(/<PackingSlipButton invoiceId=\{invoice\.id\}/);
    expect(read("../../orders/[id]/page.tsx")).toMatch(/<PackingSlipButton orderId=\{order\.id\}/);
  });
});
