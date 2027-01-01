/** @jest-environment jsdom */
// W-3478: Finish on a phone is on the screen, and a refused post says its reason in one message.
import "@testing-library/jest-dom";
import { fireEvent, screen } from "@testing-library/react";
import {
  expectOnlyThePageToasted,
  queryClientWithGlobalErrorToast,
  refusal,
} from "@/test-utils/global-error-toast";
import { renderWithProviders as render } from "@/test-utils/render";
import BatchImportPage from "./page";

const mockToast = jest.fn(); // the page's own
const mockGlobalToast = jest.fn(); // the app-wide one
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/components/BatchItemReviewModal", () => ({ BatchItemReviewModal: () => null }));
const mockPost = jest.fn();
const mockBatch = { id: "b1", status: "READY", cleanCount: 1, totalFiles: 1 };
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: async (url: string) => ({
      data: url.endsWith("/b1") ? { batch: mockBatch, items: [] } : [mockBatch],
    }),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));

const finish = async () => {
  render(<BatchImportPage />, { queryClient: queryClientWithGlobalErrorToast(mockGlobalToast) });
  return screen.findByRole("button", { name: "Finish: post 1 bills" });
};

it("a refused post shows one message, with the reason", async () => {
  mockPost.mockRejectedValue(refusal(404, { message: "Product not found" }));
  fireEvent.click(await finish());
  await expectOnlyThePageToasted(mockToast, mockGlobalToast, {
    title: "Post failed",
    description: "Product not found",
  });
});

it("the title and its buttons wrap on a narrow screen", async () => {
  const buttons = (await finish()).parentElement;
  expect(buttons).toHaveClass("flex-wrap");
  expect(buttons?.parentElement).toHaveClass("flex-wrap");
});
