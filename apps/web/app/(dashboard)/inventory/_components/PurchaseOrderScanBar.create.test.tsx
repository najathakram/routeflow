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
let mockTracked: { data?: unknown[]; isSuccess: boolean; isError: boolean } = {
  data: [],
  isSuccess: true,
  isError: false,
};
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => mockTracked,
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
        <form
          onSubmit={(e) => {
            e.preventDefault();
            p.onCreated({ id: "n1", name: "Fresh", sku: p.initialSku });
          }}
        >
          <input aria-label="field" />
          <button type="submit">save</button>
        </form>
      </div>
    );
  },
}));

const bar = () => screen.getByLabelText("Scan or type to add items") as HTMLInputElement;
const outerSubmit = jest.fn((e: React.FormEvent) => e.preventDefault());
const barEl = (onAdd: jest.Mock, canCreateProduct = true) => (
  <form
    onSubmit={outerSubmit}
    onKeyDown={(e) => {
      if (e.key === "Enter" && e.target instanceof HTMLInputElement) e.preventDefault();
    }}
  >
    <PurchaseOrderScanBar
      onAdd={onAdd}
      hasLine={() => false}
      addedIds={new Set<string>()}
      canCreateProduct={canCreateProduct}
    />
  </form>
);
const scanUnknown = async (onAdd: jest.Mock, code = "99887766", canCreateProduct = true) => {
  mockResolve.mockResolvedValueOnce({ notFound: true });
  const r = render(barEl(onAdd, canCreateProduct));
  fireEvent.change(bar(), { target: { value: code } });
  fireEvent.keyDown(bar(), { key: "Enter" });
  await screen.findByRole("alert");
  return r;
};

beforeEach(() => {
  mockTracked = { data: [], isSuccess: true, isError: false };
  outerSubmit.mockClear();
});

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
  // The window's own submit must not reach the order form around the bar (it would create the PO).
  expect(outerSubmit).not.toHaveBeenCalled();
});

it("without canCreateProduct (the Receive page) the panel has no Create product", async () => {
  await scanUnknown(jest.fn(), "99887766", false);
  expect(screen.getByRole("button", { name: "Search by name" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Create product" })).toBeNull();
});

it("waits for the tracked-categories read: no question or window until it answers", async () => {
  mockTracked = { isSuccess: false, isError: false };
  const onAdd = jest.fn();
  const r = await scanUnknown(onAdd);
  fireEvent.click(screen.getByRole("button", { name: "Create product" }));
  await new Promise((res) => setTimeout(res, 20));
  expect(screen.queryByRole("dialog")).toBeNull();
  mockTracked = { data: [], isSuccess: true, isError: false };
  r.rerender(barEl(onAdd));
  expect(await screen.findByText("sku:99887766")).toBeTruthy(); // no categories: straight to the window
});

it("a tracked business is asked the regulated question once the read answers", async () => {
  mockTracked = { isSuccess: false, isError: false };
  const onAdd = jest.fn();
  const r = await scanUnknown(onAdd);
  fireEvent.click(screen.getByRole("button", { name: "Create product" }));
  mockTracked = { data: [{ name: "Beer", active: true }], isSuccess: true, isError: false };
  r.rerender(barEl(onAdd));
  expect(await screen.findByText("Is this a licensed or regulated item?")).toBeTruthy();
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

it("Escape on the regulated question closes only the question, not a parent window", async () => {
  mockTracked = { data: [{ name: "Beer", active: true }], isSuccess: true, isError: false };
  const parentClose = jest.fn();
  const onDoc = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !e.defaultPrevented) parentClose();
  };
  document.addEventListener("keydown", onDoc);
  try {
    await scanUnknown(jest.fn());
    fireEvent.click(screen.getByRole("button", { name: "Create product" }));
    await screen.findByText("Is this a licensed or regulated item?");
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByText("Is this a licensed or regulated item?")).toBeNull(),
    );
    expect(parentClose).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("keydown", onDoc);
  }
});

it("Enter in a new-product field is not blocked by the order form's Enter guard", async () => {
  await scanUnknown(jest.fn());
  fireEvent.click(screen.getByRole("button", { name: "Create product" }));
  const input = await screen.findByLabelText("field");
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true); // false would mean preventDefault ran
});

it("says it is checking categories while the read loads", async () => {
  mockTracked = { isSuccess: false, isError: false };
  await scanUnknown(jest.fn());
  fireEvent.click(screen.getByRole("button", { name: "Create product" }));
  expect(await screen.findByText("Checking categories…")).toBeTruthy();
});

it("a failed categories read still asks the regulated question (fails closed)", async () => {
  mockTracked = { isSuccess: false, isError: true };
  await scanUnknown(jest.fn());
  fireEvent.click(screen.getByRole("button", { name: "Create product" }));
  expect(await screen.findByText("Is this a licensed or regulated item?")).toBeTruthy();
});
