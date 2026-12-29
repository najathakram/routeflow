import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { EditedTotals, PlaceTotals } from "./ProductTotals";

// W-2719: whether a place shows "Total by product", and what an edit screen reads to fill it.

let mockSettings: () => Promise<unknown>;
let mockLines: () => Promise<unknown>;
let mockProducts: Record<string, unknown> = {};
const mockGet = jest.fn((url: string) =>
  url.startsWith("/settings")
    ? (url === "/settings" ? mockSettings() : mockLines()).then((data) => ({ data }))
    : Promise.resolve({ data: mockProducts[url.replace("/products/", "")] }),
);
jest.mock("@/lib/api-client", () => ({ apiClient: { get: (url: string) => mockGet(url) } }));

const product = (id: string) => ({
  id,
  name: id,
  parentProductId: "fam",
  parent: { name: "Acme Pod" },
});
const line = (id: string, qty: number) => ({ productId: id, qty, product: product(id) });
const LINES = [line("p1", 2), line("p2", 3)];
const block = () => screen.queryByRole("region", { name: "Total by product" });
const settle = () => waitFor(() => expect(mockGet).toHaveBeenCalledWith("/settings"));

beforeEach(() => {
  mockGet.mockClear();
  mockProducts = {};
  mockSettings = () => Promise.resolve({});
  mockLines = () => Promise.resolve({ productLines: [] });
});

describe("PlaceTotals (W-2719)", () => {
  it("never saved: a screen place shows one row with the sum", async () => {
    renderWithProviders(<PlaceTotals place="orders" lines={LINES} />);
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod5 pcs"));
  });

  it("the place unticked, or all unticked: no block", async () => {
    mockSettings = () => Promise.resolve({ productTotalsPlaces: ["invoices", "counter"] });
    renderWithProviders(<PlaceTotals place="orders" lines={LINES} />);
    await settle();
    await new Promise((r) => setTimeout(r, 20));
    expect(block()).toBeNull();
    expect(mockGet).not.toHaveBeenCalledWith("/settings/invoice"); // the list is read only to show it
  });

  it("nothing while the confirmed lines load; families alone if they can't be read", async () => {
    mockLines = () => new Promise(() => {});
    const { unmount } = renderWithProviders(<PlaceTotals place="orders" lines={LINES} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/settings/invoice"));
    expect(block()).toBeNull();
    unmount();
    mockLines = () => Promise.reject(new Error("down"));
    renderWithProviders(<PlaceTotals place="orders" lines={LINES} />);
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod5 pcs"));
  });

  it("nothing while the setting loads", () => {
    mockSettings = () => new Promise(() => {});
    renderWithProviders(<PlaceTotals place="counter" lines={LINES} />);
    expect(block()).toBeNull();
  });

  it("an unreadable setting shows the default", async () => {
    mockSettings = () => Promise.reject(new Error("down"));
    renderWithProviders(<PlaceTotals place="counter" lines={LINES} />);
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod5 pcs"));
  });

  it("a line whose product wasn't kept (held or parked before this) hides it", async () => {
    renderWithProviders(
      <PlaceTotals place="counter" lines={[...LINES, { productId: "p3", qty: 1 }]} />,
    );
    await settle();
    await new Promise((r) => setTimeout(r, 20));
    expect(block()).toBeNull();
  });
});

describe("EditedTotals (W-2719)", () => {
  it("reads a product the document didn't come with, and counts it under its family", async () => {
    mockProducts = { p2: product("p2") };
    renderWithProviders(
      <EditedTotals
        place="invoices"
        lines={[
          { id: "l1", productId: "p1", qty: 2 },
          { productId: "p2", qty: 3 },
        ]}
        stored={[{ id: "l1", productId: "p1", product: product("p1") }]}
      />,
    );
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod5 pcs"));
    expect(mockGet).toHaveBeenCalledWith("/products/p2");
    expect(mockGet).not.toHaveBeenCalledWith("/products/p1");
  });
});

it("lines already counted stay while a new product loads (W-2719)", async () => {
  mockProducts = { p3: new Promise(() => {}) };
  renderWithProviders(
    <EditedTotals
      place="orders"
      lines={[...LINES, { productId: "p3", qty: 4 }]}
      stored={LINES.map((l) => ({ productId: l.productId, product: l.product }))}
    />,
  );
  await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/products/p3"));
  await waitFor(() => expect(block()).toHaveTextContent("Acme Pod5 pcs"));
  expect(screen.getByRole("status")).toHaveTextContent("Adding the new product…");
});
