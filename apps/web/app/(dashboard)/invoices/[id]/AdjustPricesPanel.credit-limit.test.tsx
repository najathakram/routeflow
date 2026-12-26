/**
 * C-2b (Lens ruling 12-02): a price adjustment that raises an issued plain invoice past the customer's credit limit is
 * refused with 409 CREDIT_LIMIT_EXCEEDED (SINGLE, or a bulk run at pre-flight). The panel hands it to the page's credit
 * guard (`useCreditLimitGuard`, the same dialog a refused send opens), never a toast; the global handler already skips
 * the code. A bulk run refused mid-batch names the credit limit in its PARTIAL summary.
 */
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, MutationCache } from "@tanstack/react-query";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { useCreditLimitGuard } from "@/components/CreditLimitGuardDialog";
import { AdjustPricesPanel } from "./AdjustPricesPanel";

const toast = jest.fn();
const post = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast, dismiss: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a) },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));

const invoice: any = {
  id: "inv-1",
  customer: { id: "cust-1", businessName: "Acme Foods" },
  items: [{ id: "l1", description: "Widget", qty: 1, unitPrice: 100 }],
};
const reject = (status: number, data: object) =>
  post.mockRejectedValueOnce(
    Object.assign(new Error("Request failed"), { response: { status, data } }),
  );

/** The page's wiring: one credit guard for the page, its `caught` handed to the panel. */
function Page() {
  const credit = useCreditLimitGuard(invoice.customer.id);
  return (
    <>
      <AdjustPricesPanel invoice={invoice} onClose={jest.fn()} onCreditRefused={credit.caught} />
      {credit.dialog}
    </>
  );
}
function setup() {
  const client = new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _v, _c, mutation) =>
        handleMutationError(error, mutation as any, toast, { push: jest.fn() }),
    }),
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
}
const apply = () => fireEvent.click(screen.getByRole("button", { name: /Apply price changes/ }));

beforeEach(() => jest.clearAllMocks());

describe("AdjustPricesPanel: a credit-limit refusal (C-2b)", () => {
  it("P5: a 409 CREDIT_LIMIT_EXCEEDED opens the credit dialog with the server's limit and exposure, and no toast", async () => {
    reject(409, {
      code: "CREDIT_LIMIT_EXCEEDED",
      message:
        "This edit would take the customer's exposure to 1030.00, over their credit limit of 1000.00.",
      limit: 1000,
      exposure: 1030,
    });
    setup();
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "90" } }); // W-2012: Apply needs a change
    apply();
    expect(await screen.findByText("Credit limit exceeded")).toBeInTheDocument();
    expect(screen.getByText("$1,030.00")).toBeInTheDocument();
    expect(screen.getByText("$1,000.00")).toBeInTheDocument();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(toast).not.toHaveBeenCalled();
  });

  it("a bulk run refused mid-batch for credit says so in its PARTIAL summary", async () => {
    reject(409, {
      code: "PRICE_ADJUSTMENT_PARTIAL",
      message: "raw",
      applied: ["a"],
      refused: {
        invoiceId: "b",
        invoiceNumber: "INV-2",
        code: "CREDIT_LIMIT_EXCEEDED",
        message: "raw",
      },
      skipped: ["c"],
    });
    setup();
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "90" } });
    fireEvent.click(screen.getByLabelText(/All invoices for/));
    apply();
    expect(
      await screen.findByText(
        "INV-2 would take the customer over their credit limit, so it was not updated.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Credit limit exceeded")).not.toBeInTheDocument();
  });
});
