import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { DueDigestToggle } from "./DueDigestToggle";

/** W-2349. The personal opt-out of the invoices-due email: absent = on, only "false" opts out. */
const get = jest.fn();
const patch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
  },
}));

beforeEach(() => jest.clearAllMocks());

describe("DueDigestToggle", () => {
  it("is ON when the preference is absent", async () => {
    get.mockResolvedValue({ data: {} });
    renderWithProviders(<DueDigestToggle />);
    expect(await screen.findByRole("switch", { name: /invoice due email/i })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it('is OFF when the preference is "false"', async () => {
    get.mockResolvedValue({ data: { invoiceDueDigestEnabled: "false" } });
    renderWithProviders(<DueDigestToggle />);
    expect(await screen.findByRole("switch", { name: /invoice due email/i })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it('switching it off writes invoiceDueDigestEnabled = "false"', async () => {
    get.mockResolvedValue({ data: {} });
    patch.mockResolvedValue({ data: { invoiceDueDigestEnabled: "false" } });
    renderWithProviders(<DueDigestToggle />);
    fireEvent.click(await screen.findByRole("switch", { name: /invoice due email/i }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith("/users/me/preferences", {
        invoiceDueDigestEnabled: "false",
      }),
    );
  });

  it("can be switched back on", async () => {
    get.mockResolvedValue({ data: { invoiceDueDigestEnabled: "false" } });
    patch.mockResolvedValue({ data: {} });
    renderWithProviders(<DueDigestToggle />);
    fireEvent.click(await screen.findByRole("switch", { name: /invoice due email/i }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith("/users/me/preferences", {
        invoiceDueDigestEnabled: "true",
      }),
    );
  });
});
