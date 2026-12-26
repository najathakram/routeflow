/** W-3064: the list shows the day its From / To filter finds an estimate under. */
import { createTestQueryClient, renderWithProviders, screen } from "@/test-utils/render";
import EstimatesPage from "./page";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/estimates",
}));
const estimate = (estimateNumber: string, issueDate: string | null) => ({
  id: estimateNumber,
  estimateNumber,
  status: "DRAFT",
  total: 10,
  items: [],
  customer: { id: "c1", businessName: "Acme" },
  issueDate,
  createdAt: "2026-12-25T02:00:00.000Z", // 8 PM on the 24th in Chicago
});
jest.mock("@/lib/api/estimates", () => ({
  ...jest.requireActual("@/lib/api/estimates"),
  useEstimates: () => ({
    data: {
      data: [estimate("EST-1", null), estimate("EST-2", "2026-12-20T00:00:00.000Z")],
      meta: { total: 2, page: 1, limit: 20, totalPages: 1 },
    },
    isLoading: false,
    isError: false,
  }),
}));

it("no date of its own: the business's day it was made; else its own date", () => {
  const qc = createTestQueryClient();
  qc.setQueryData(["settings"], { timezone: "America/Chicago" });
  renderWithProviders(<EstimatesPage />, { queryClient: qc });
  expect(screen.getByText("EST-1").closest("tr")).toHaveTextContent("Dec 24, 2026");
  expect(screen.getByText("EST-2").closest("tr")).toHaveTextContent("Dec 20, 2026");
});
