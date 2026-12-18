import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { DueDigestCard, DUE_DIGEST_COPY } from "./DueDigestCard";

/** W-2349. The business cadence of the invoices-due email: a choice over `invoicing.dueAlertOffsets` (default off). */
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
        key: "invoicing.dueAlertOffsets",
        default: "off",
        description: "registry text",
        schema: { type: "string", enum: ["off", "due-day", "standard"] },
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

describe("DueDigestCard", () => {
  it("shows Off selected when there is no stored row", async () => {
    mockGet.mockResolvedValue(policies([]));
    renderWithProviders(<DueDigestCard canEdit />);
    expect(await screen.findByRole("radio", { name: "Off" })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Standard/ })).not.toBeChecked();
  });

  it("shows the stored choice in plain words, never the raw key", async () => {
    mockGet.mockResolvedValue(policies([tenantRow("due-day")]));
    const { container } = renderWithProviders(<DueDigestCard canEdit />);
    expect(await screen.findByRole("radio", { name: "On the due day only" })).toBeChecked();
    expect(container.textContent).not.toMatch(/due-day|dueAlertOffsets|registry text/);
  });

  it("choosing Standard sends PUT /policies/invoicing.dueAlertOffsets with standard", async () => {
    mockGet.mockResolvedValue(policies([]));
    renderWithProviders(<DueDigestCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: /Standard/ }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0][0]).toBe("/policies/invoicing.dueAlertOffsets");
    expect(mockPut.mock.calls[0][1]).toMatchObject({ scopeType: "TENANT", value: "standard" });
    expect(typeof mockPut.mock.calls[0][1].reason).toBe("string");
  });

  it("choosing the value already saved sends nothing", async () => {
    mockGet.mockResolvedValue(policies([tenantRow("standard")]));
    renderWithProviders(<DueDigestCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: /Standard/ }));
    expect(mockPut).not.toHaveBeenCalled();
  });

  it("a non-admin sees the choice read-only and cannot save", async () => {
    mockGet.mockResolvedValue(policies([]));
    renderWithProviders(<DueDigestCard canEdit={false} />);
    expect(await screen.findByRole("radio", { name: /Standard/ })).toBeDisabled();
    expect(screen.getByText(DUE_DIGEST_COPY.readOnly)).toBeInTheDocument();
  });

  it("a failed save shows fixed words, never the server text", async () => {
    mockGet.mockResolvedValue(policies([]));
    mockPut.mockRejectedValue(new Error("boom: secret server text"));
    renderWithProviders(<DueDigestCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: /Standard/ }));
    expect(await screen.findByText(DUE_DIGEST_COPY.saveFailed)).toBeInTheDocument();
    expect(screen.queryByText(/secret server text/)).toBeNull();
  });
});
