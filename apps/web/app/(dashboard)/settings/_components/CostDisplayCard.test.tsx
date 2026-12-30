import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { CostDisplayCard } from "./CostDisplayCard";

/** W-3689. Settings, Costing: do costs start hidden or shown. A choice over the policy `pricing.costDisplay`. */
const mockGet = jest.fn();
const mockPut = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    put: (...a: unknown[]) => mockPut(...a),
  },
}));
const policies = (active: unknown[]) => ({
  data: {
    policies: [
      {
        key: "pricing.costDisplay",
        default: "standard",
        description: "registry text",
        schema: { type: "string", enum: ["standard", "off", "hidden", "shown"] },
        active,
      },
    ],
  },
});
const row = (value: string) => [{ scopeType: "TENANT", scopeId: null, value }];
const hidden = () => screen.findByRole("radio", { name: /Costs start hidden/ });
const shown = () => screen.getByRole("radio", { name: /Costs start shown/ });
const NOT_CHOSEN =
  /New sale, invoice edit and orders open with costs hidden, the other pages with costs shown/;

beforeEach(() => {
  jest.clearAllMocks();
  mockPut.mockResolvedValue({ data: {} });
});

it("no choice stored: nothing is marked, and one plain line says what happens now", async () => {
  mockGet.mockResolvedValue(policies([]));
  renderWithProviders(<CostDisplayCard canEdit />);
  expect(await hidden()).not.toBeChecked();
  expect(shown()).not.toBeChecked();
  expect(screen.getByText(NOT_CHOSEN)).toBeInTheDocument();
});

it.each([
  ["hidden", true],
  ["shown", false],
])("a stored %s is marked, without the line", async (value, isHidden) => {
  mockGet.mockResolvedValue(policies(row(value)));
  renderWithProviders(<CostDisplayCard canEdit />);
  const h = (await hidden()) as HTMLInputElement;
  expect(h.checked).toBe(isHidden);
  expect((shown() as HTMLInputElement).checked).toBe(!isHidden);
  expect(screen.queryByText(NOT_CHOSEN)).toBeNull();
});

it("only the two choices are offered", async () => {
  mockGet.mockResolvedValue(policies([]));
  renderWithProviders(<CostDisplayCard canEdit />);
  await hidden();
  expect(screen.getAllByRole("radio")).toHaveLength(2);
});

it("choosing hidden saves it for the business", async () => {
  mockGet.mockResolvedValue(policies([]));
  renderWithProviders(<CostDisplayCard canEdit />);
  fireEvent.click(await hidden());
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
  expect(mockPut.mock.calls[0][0]).toBe("/policies/pricing.costDisplay");
  expect(mockPut.mock.calls[0][1]).toMatchObject({ scopeType: "TENANT", value: "hidden" });
});

it("a person who isn't an admin can read it but not change it", async () => {
  mockGet.mockResolvedValue(policies(row("hidden")));
  renderWithProviders(<CostDisplayCard canEdit={false} />);
  expect(await hidden()).toBeDisabled();
  expect(shown()).toBeDisabled();
});
