import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { PackingSlipCard, PACKING_SLIP_COPY } from "./PackingSlipCard";

/**
 * Settings -> Packing slips. A choice over the tenant policy `orders.packingSlipAllPaths`.
 * The server default is every order (all_paths), so no stored row shows "Every order" selected.
 * Saving sends PUT /policies/orders.packingSlipAllPaths. A non-admin reads only.
 */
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
        key: "orders.packingSlipAllPaths",
        default: "all_paths",
        description: "registry text",
        active,
      },
    ],
  },
});
const tenantRow = (value: string) => ({ scopeType: "TENANT", scopeId: null, value });

beforeEach(() => {
  jest.clearAllMocks();
  mockPut.mockResolvedValue({ data: {} });
});

describe("PackingSlipCard", () => {
  it("shows Every order selected when there is no stored row (the default)", async () => {
    mockGet.mockResolvedValue(policies([]));
    renderWithProviders(<PackingSlipCard canEdit />);
    const every = await screen.findByRole("radio", { name: PACKING_SLIP_COPY.every });
    expect(every).toBeChecked();
    expect(screen.getByRole("radio", { name: PACKING_SLIP_COPY.carrierOnly })).not.toBeChecked();
  });

  it("shows plain words, never the registry text or its internal keys", async () => {
    mockGet.mockResolvedValue({
      data: {
        policies: [
          {
            key: "orders.packingSlipAllPaths",
            default: "all_paths",
            description: "'all_paths' = every order. 'ship_only' = carrier (SHIP) orders only.",
            active: [],
          },
        ],
      },
    });
    const { container } = renderWithProviders(<PackingSlipCard canEdit />);
    await screen.findByRole("radio", { name: PACKING_SLIP_COPY.every });
    expect(container.textContent).not.toMatch(/all_paths|ship_only|\(SHIP\)/);
    expect(screen.getByText(PACKING_SLIP_COPY.fallbackHelp)).toBeInTheDocument();
  });

  it("shows Carrier orders only selected when the tenant row says ship_only", async () => {
    mockGet.mockResolvedValue(policies([tenantRow("ship_only")]));
    renderWithProviders(<PackingSlipCard canEdit />);
    expect(await screen.findByRole("radio", { name: PACKING_SLIP_COPY.carrierOnly })).toBeChecked();
  });

  it("choosing Every order sends PUT /policies/orders.packingSlipAllPaths with all_paths", async () => {
    mockGet.mockResolvedValue(policies([tenantRow("ship_only")]));
    renderWithProviders(<PackingSlipCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: PACKING_SLIP_COPY.every }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0][0]).toBe("/policies/orders.packingSlipAllPaths");
    expect(mockPut.mock.calls[0][1]).toMatchObject({ scopeType: "TENANT", value: "all_paths" });
    expect(typeof mockPut.mock.calls[0][1].reason).toBe("string");
  });

  it("choosing Carrier orders only sends ship_only", async () => {
    mockGet.mockResolvedValue(policies([]));
    renderWithProviders(<PackingSlipCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: PACKING_SLIP_COPY.carrierOnly }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0][1]).toMatchObject({ value: "ship_only" });
  });

  it("a non-admin sees the choice read-only and cannot save", async () => {
    mockGet.mockResolvedValue(policies([]));
    renderWithProviders(<PackingSlipCard canEdit={false} />);
    const carrier = await screen.findByRole("radio", { name: PACKING_SLIP_COPY.carrierOnly });
    expect(carrier).toBeDisabled();
    expect(screen.getByText(PACKING_SLIP_COPY.readOnly)).toBeInTheDocument();
  });
});

/** W-3737: the second choice on the card, the policy `orders.packingSlipNotes`; "hide" is the default. */
describe("PackingSlipCard: order notes", () => {
  const withNotes = (active: unknown[] = []) => {
    const res = policies([]);
    const notes = { key: "orders.packingSlipNotes", default: "hide", description: "", active };
    return { data: { policies: [...res.data.policies, notes] } };
  };
  const box = () => screen.findByRole("checkbox", { name: PACKING_SLIP_COPY.notes });

  it("is off by default, and says that customers see the notes", async () => {
    mockGet.mockResolvedValue(withNotes());
    renderWithProviders(<PackingSlipCard canEdit />);
    expect(await box()).not.toBeChecked();
    expect(await box()).toHaveAccessibleDescription(/customers see/i);
  });

  it.each([
    ["on", [], "show", PACKING_SLIP_COPY.savedNotesOn],
    ["off", [tenantRow("show")], "hide", PACKING_SLIP_COPY.savedNotesOff],
  ])("turning it %s saves only the notes choice", async (_, active, value, said) => {
    mockGet.mockResolvedValue(withNotes(active));
    renderWithProviders(<PackingSlipCard canEdit />);
    fireEvent.click(await box());
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(mockPut.mock.calls).toEqual([
      [
        "/policies/orders.packingSlipNotes",
        { scopeType: "TENANT", value, reason: "Changed in Settings" },
      ],
    ]);
  });

  it("a failed save says so", async () => {
    mockGet.mockResolvedValue(withNotes());
    mockPut.mockRejectedValue(new Error("down"));
    renderWithProviders(<PackingSlipCard canEdit />);
    fireEvent.click(await box());
    expect(await screen.findByText(PACKING_SLIP_COPY.saveFailed)).toBeInTheDocument();
  });

  it("a non-admin reads it only", async () => {
    mockGet.mockResolvedValue(withNotes([tenantRow("show")]));
    renderWithProviders(<PackingSlipCard canEdit={false} />);
    expect(await box()).toBeChecked();
    expect(await box()).toBeDisabled();
  });
});
