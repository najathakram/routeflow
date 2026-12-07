/**
 * W-1481 PR 1: the unknown-code panel's "Create product" action. It opens the counter's new-product flow
 * (useCounterNewItem) with the scanned code as the SKU; on created, exactly ONE PO line is added and the
 * cursor returns to the scan box.
 */
import * as React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { PurchaseOrderScanBar } from "./PurchaseOrderScanBar";

jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast: jest.fn() }) };
});
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: [] }, isFetching: false }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [], isSuccess: true }),
}));
const mockResolve = jest.fn();
jest.mock("@/lib/barcode-resolve", () => ({
  ...jest.requireActual("@/lib/barcode-resolve"),
  resolveProductByCode: (...a: unknown[]) => mockResolve(...a),
}));
jest.mock("@/lib/scan-cue", () => ({ playScanCue: jest.fn(), unlockScanCue: jest.fn() }));
const mockModal = jest.fn();
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: (p: any) => {
    mockModal(p);
    return (
      <div role="dialog" aria-label="New product">
        <span>sku:{p.initialSku}</span>
        <button onClick={() => p.onCreated({ id: "n1", name: "Fresh", sku: p.initialSku })}>
          save
        </button>
      </div>
    );
  },
}));

const bar = () => screen.getByLabelText("Scan or type to add items") as HTMLInputElement;
const scanUnknown = async (onAdd: jest.Mock, code = "99887766") => {
  mockResolve.mockResolvedValueOnce({ notFound: true });
  render(<PurchaseOrderScanBar onAdd={onAdd} hasLine={() => false} addedIds={new Set<string>()} />);
  fireEvent.change(bar(), { target: { value: code } });
  fireEvent.keyDown(bar(), { key: "Enter" });
  await screen.findByRole("alert");
};

it("Create product opens the new-product window with the scanned code as the SKU", async () => {
  await scanUnknown(jest.fn());
  fireEvent.click(screen.getByRole("button", { name: "Create product" }));
  expect(await screen.findByText("sku:99887766")).toBeTruthy();
});

it("on created, exactly one line is added and the scan box has focus", async () => {
  const onAdd = jest.fn((_p: object, _l?: unknown) => ({ created: true }));
  await scanUnknown(onAdd);
  fireEvent.click(screen.getByRole("button", { name: "Create product" }));
  fireEvent.click(await screen.findByText("save"));
  await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(1));
  expect(onAdd.mock.calls[0][0]).toMatchObject({ id: "n1" });
  expect(document.activeElement).toBe(bar());
  expect(screen.queryByRole("alert")).toBeNull();
});

it("the counter path (useCounterNewItem default) still requires a price; the PO path does not", async () => {
  const { useCounterNewItem } = jest.requireActual("../../orders/_components/CounterNewItem");
  const Probe = ({ requirePrice }: { requirePrice?: boolean }) => {
    const item = useCounterNewItem({
      allowed: true,
      add: jest.fn(),
      refocus: jest.fn(),
      onAdded: jest.fn(),
      ...(requirePrice === undefined ? {} : { requirePrice }),
    });
    React.useEffect(() => item.open?.("12345678", "scanBox"), []); // eslint-disable-line react-hooks/exhaustive-deps
    return <>{item.modal}</>;
  };
  mockModal.mockClear();
  const r = render(<Probe />);
  await screen.findByRole("dialog");
  expect(mockModal.mock.calls.at(-1)?.[0].requirePrice).toBe(true);
  r.unmount();
  mockModal.mockClear();
  render(<Probe requirePrice={false} />);
  await screen.findByRole("dialog");
  expect(mockModal.mock.calls.at(-1)?.[0].requirePrice).toBe(false);
});
