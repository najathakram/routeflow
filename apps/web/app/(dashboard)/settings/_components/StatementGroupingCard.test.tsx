import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { StatementGroupingCard, STATEMENT_GROUPING_COPY } from "./StatementGroupingCard";

/**
 * W-1475 R15/T29. Settings -> Statements: how a business groups the invoices on its customer
 * statements. A choice over the tenant policy `invoicing.statementGrouping` (default `status`).
 * Saving sends PUT /policies/invoicing.statementGrouping. A non-admin reads only.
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

const policies = (active: unknown[], values: string[] = ["status", "aging"]) => ({
  data: {
    policies: [
      {
        key: "invoicing.statementGrouping",
        default: "status",
        description: "registry text",
        schema: { type: "string", enum: values },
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

describe("StatementGroupingCard", () => {
  it("shows By status selected when there is no stored row (the default)", async () => {
    mockGet.mockResolvedValue(policies([]));
    renderWithProviders(<StatementGroupingCard canEdit />);
    expect(await screen.findByRole("radio", { name: /By status/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /By days late/ })).not.toBeChecked();
  });

  it("shows By days late selected when the tenant row says aging, in plain words", async () => {
    mockGet.mockResolvedValue(policies([tenantRow("aging")]));
    const { container } = renderWithProviders(<StatementGroupingCard canEdit />);
    expect(await screen.findByRole("radio", { name: /By days late/ })).toBeChecked();
    expect(container.textContent).not.toMatch(/aging|invoicing\.statementGrouping|registry text/);
  });

  it("choosing By days late sends PUT /policies/invoicing.statementGrouping with aging", async () => {
    mockGet.mockResolvedValue(policies([]));
    renderWithProviders(<StatementGroupingCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: /By days late/ }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0][0]).toBe("/policies/invoicing.statementGrouping");
    expect(mockPut.mock.calls[0][1]).toMatchObject({ scopeType: "TENANT", value: "aging" });
    expect(typeof mockPut.mock.calls[0][1].reason).toBe("string");
  });

  it("the saved toast names the new value: days late", async () => {
    mockGet.mockResolvedValue(policies([]));
    renderWithProviders(<StatementGroupingCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: /By days late/ }));
    expect(await screen.findByText("Statements now group by days late.")).toBeInTheDocument();
  });

  it("the saved toast names the new value: status", async () => {
    mockGet.mockResolvedValue(policies([tenantRow("aging")]));
    renderWithProviders(<StatementGroupingCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: /By status/ }));
    expect(await screen.findByText("Statements now group by status.")).toBeInTheDocument();
  });

  it("choosing the value already saved sends nothing", async () => {
    mockGet.mockResolvedValue(policies([tenantRow("aging")]));
    renderWithProviders(<StatementGroupingCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: /By days late/ }));
    expect(mockPut).not.toHaveBeenCalled();
  });

  it("never shows a raw key: a value with no words is not offered", async () => {
    mockGet.mockResolvedValue(policies([], ["status", "aging", "kind"]));
    const { container } = renderWithProviders(<StatementGroupingCard canEdit />);
    await screen.findByRole("radio", { name: /By status/ });
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(container.textContent).not.toMatch(/kind/);
  });

  it("a READ_ONLY refusal gives exactly one toast, the shared read-only line", async () => {
    mockGet.mockResolvedValue(policies([]));
    mockPut.mockRejectedValue({ response: { status: 403, data: { code: "READ_ONLY" } } });
    renderWithProviders(<StatementGroupingCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: /By days late/ }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getAllByRole("status").length).toBeGreaterThan(0));
    expect(screen.queryByText(STATEMENT_GROUPING_COPY.saveFailed)).toBeNull();
    expect(screen.getAllByText(/read-only|read only/i)).toHaveLength(1);
  });

  it("a non-admin sees the choice read-only and cannot save", async () => {
    mockGet.mockResolvedValue(policies([]));
    renderWithProviders(<StatementGroupingCard canEdit={false} />);
    expect(await screen.findByRole("radio", { name: /By days late/ })).toBeDisabled();
    expect(screen.getByText(STATEMENT_GROUPING_COPY.readOnly)).toBeInTheDocument();
  });

  it("a failed save shows fixed words, never the server text", async () => {
    mockGet.mockResolvedValue(policies([]));
    mockPut.mockRejectedValue(new Error("boom: secret server text"));
    renderWithProviders(<StatementGroupingCard canEdit />);
    fireEvent.click(await screen.findByRole("radio", { name: /By days late/ }));
    expect(await screen.findByText(STATEMENT_GROUPING_COPY.saveFailed)).toBeInTheDocument();
    expect(screen.queryByText(/secret server text/)).toBeNull();
  });
});
