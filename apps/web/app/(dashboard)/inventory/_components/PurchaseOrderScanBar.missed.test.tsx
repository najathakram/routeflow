/**
 * W-1482 D1 (BETA M1): a code that is not on the order is a plain miss. The bar clears, plays its miss cue, leaves
 * the status line to the caller's hint, and the NEXT scan lands on its own (the refused path used to put the code
 * back and glue the next scan onto it).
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
const mockResolve = jest.fn();
jest.mock("@/lib/barcode-resolve", () => ({
  ...jest.requireActual("@/lib/barcode-resolve"),
  resolveProductByCode: (...a: unknown[]) => mockResolve(...a),
}));
const mockPlay = jest.fn();
jest.mock("@/lib/scan-cue", () => ({
  playScanCue: (...a: unknown[]) => mockPlay(...a),
  unlockScanCue: jest.fn(),
}));

const hit = (product: object) => ({ product, source: "barcode" as const });
const off = { id: "a", name: "Gizmo", unitsPerBox: null, barcode: "111" };
const on = { id: "b", name: "Widget", unitsPerBox: null, barcode: "222" };
const bar = () => screen.getByLabelText("Scan or type to add items") as HTMLInputElement;
const scan = (code: string) => {
  fireEvent.change(bar(), { target: { value: code } });
  fireEvent.keyDown(bar(), { key: "Enter" });
};

it("an off-order scan clears the bar with the miss cue, then a valid scan adds its own line", async () => {
  const onAdd = jest.fn((p: { id: string }) =>
    p.id === "a" ? { created: false, missed: true } : { created: false },
  );
  render(<PurchaseOrderScanBar onAdd={onAdd} hasLine={() => false} addedIds={new Set<string>()} />);
  mockResolve.mockResolvedValueOnce(hit(off));
  scan("111");
  await waitFor(() => expect(mockPlay).toHaveBeenCalledWith("rejected"));
  expect(bar().value).toBe("");
  expect(screen.queryByText(/Added|One more/)).toBeNull();

  mockResolve.mockResolvedValueOnce(hit(on));
  scan("222");
  await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(2));
  expect(onAdd.mock.calls[1][0]).toMatchObject({ id: "b" });
  expect(mockResolve.mock.calls[1][0]).toBe("222"); // the second code was looked up alone, not glued
  expect(mockPlay).toHaveBeenLastCalledWith("accepted");
});

it("D3: the scan input has a 44px hit target", () => {
  render(
    <PurchaseOrderScanBar onAdd={jest.fn()} hasLine={() => false} addedIds={new Set<string>()} />,
  );
  expect(screen.getByLabelText("Scan or type to add items").className).toMatch(/min-h-\[44px\]/);
});
