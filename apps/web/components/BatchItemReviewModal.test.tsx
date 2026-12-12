import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { BatchItemReviewModal } from "./BatchItemReviewModal";

/** W-2016: a scanner guess is shown with one clear accept button, and accepting sends the existing patch. */
const mutate = jest.fn();
jest.mock("@/lib/api/batch-import", () => ({
  useUpdateBatchItem: () => ({ mutate, isPending: false }),
  useResolveItem: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({ useSuppliers: () => ({ data: [] }) }));
jest.mock("./SupplierSelect", () => ({ SupplierSelect: () => null }));
jest.mock("./SearchableProductPicker", () => ({ SearchableProductPicker: () => null }));
jest.mock("./ProductCreateModal", () => ({ ProductCreateModal: () => null }));
jest.mock("@routeflow/ui/web", () => ({
  Button: (p: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...p} />,
  useToast: () => ({ toast: jest.fn() }),
  cn: (...a: unknown[]) => a.filter(Boolean).join(" "),
}));

const item = (line: Record<string, unknown>) =>
  ({
    id: "i1",
    supplierName: "Acme Foods",
    supplierMatchId: "s1",
    supplierUnresolved: false,
    extractedPayload: { items: [{ extractedName: "Cola 12pk", qty: 2, unitCost: 5, ...line }] },
  }) as never;

describe("BatchItemReviewModal guessed lines", () => {
  beforeEach(() => mutate.mockClear());

  it("shows the guess by name with a Use button, and Save sends { index, productId }", () => {
    render(
      <BatchItemReviewModal
        batchId="b1"
        onClose={jest.fn()}
        item={item({ matchedProductId: "p1", matchedProductName: "Cola 330ml", confidence: "low" })}
      />,
    );
    expect(screen.getByText("1 need review")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use Cola 330ml" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mutate.mock.calls[0][0]).toMatchObject({ lines: [{ index: 0, productId: "p1" }] });
  });

  const cola = { matchedProductId: "p1", matchedProductName: "Cola 330ml" };

  it("a medium line with candidates (guess first) shows one accept button, not a second chip", () => {
    render(
      <BatchItemReviewModal
        batchId="b1"
        onClose={jest.fn()}
        item={item({
          ...cola,
          confidence: "medium",
          candidates: [
            { productId: "p1", name: "Cola 330ml", sku: null, score: 0.72 },
            { productId: "p2", name: "Cola 500ml", sku: null, score: 0.6 },
          ],
        })}
      />,
    );
    expect(screen.getAllByRole("button", { name: /Cola 330ml/ })).toHaveLength(1);
    expect(screen.queryByText(/Did you mean Cola 330ml/)).not.toBeInTheDocument();
    expect(screen.getByText(/Did you mean Cola 500ml/)).toBeInTheDocument();
  });

  it("a line with no confidence field is pending, and a reviewed one is not", () => {
    const { unmount } = render(
      <BatchItemReviewModal batchId="b1" onClose={jest.fn()} item={item({ ...cola })} />,
    );
    expect(screen.getByText("1 need review")).toBeInTheDocument();
    unmount();
    render(
      <BatchItemReviewModal
        batchId="b1"
        onClose={jest.fn()}
        item={item({ ...cola, confidence: "low", reviewed: true })}
      />,
    );
    expect(screen.queryByText(/need review/)).not.toBeInTheDocument();
  });

  it("a high-confidence line is not pending", () => {
    render(
      <BatchItemReviewModal
        batchId="b1"
        onClose={jest.fn()}
        item={item({ ...cola, confidence: "high" })}
      />,
    );
    expect(screen.queryByText(/need review/)).not.toBeInTheDocument();
  });

  it("Keep custom then Undo on a guess brings the guess and its Use button back", () => {
    render(
      <BatchItemReviewModal
        batchId="b1"
        onClose={jest.fn()}
        item={item({ ...cola, confidence: "low" })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Keep custom" }));
    expect(screen.getByText(/Kept as a custom line/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use Cola 330ml" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByRole("button", { name: "Use Cola 330ml" })).toBeInTheDocument();
  });

  it("after Use, keyboard focus lands on Save, not the page body", () => {
    render(
      <BatchItemReviewModal
        batchId="b1"
        onClose={jest.fn()}
        item={item({ ...cola, confidence: "low" })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use Cola 330ml" }));
    expect(screen.getByRole("button", { name: "Save" })).toHaveFocus();
  });
});
