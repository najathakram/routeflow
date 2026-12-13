import { render, screen } from "@testing-library/react";
import AuditLogsPage from "./page";

/**
 * W-2006: the back office audit list leaves out the counter pickup's internal work records, and says so
 * under the heading, in words a reader can check against the list.
 */
jest.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("") }));
jest.mock("@/lib/admin-api", () => ({
  superAdminClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data: /\/audit-logs\?/.test(url)
          ? { data: [], meta: { total: 0, page: 1, limit: 50, pages: 1 } }
          : { actions: [], data: [] },
      }),
    ),
  },
}));

describe("back office Audit logs page (W-2006)", () => {
  it("says that internal pickup records are not listed", async () => {
    render(<AuditLogsPage />);
    expect(
      await screen.findByText("Internal counter pickup records are not listed here."),
    ).toBeInTheDocument();
  });
});
