import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import SettingsImportPage from "./page";

/** W-3356 G2: a first box size typed in Finish setup. Confirm works without the button; it always sends size and price. */
const toast = jest.fn();
const patch = jest.fn();
let product: any;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast, dismiss: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ title: "", setTitle: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: async (url: string) => {
      if (url === "/import/resolution/incomplete") return { data: [product] };
      return { data: url === "/products/p1" ? product : [] };
    },
    patch: (...a: unknown[]) => patch(...a),
  },
}));

const mount = async (over: object = {}) => {
  product = {
    ...{ id: "p1", name: "Acme Cherry", sku: "C-1", unit: "each", pricePerUnit: "15.00" },
    ...{ standardCost: null, unitsPerBox: null, currentStock: "5", ...over },
  };
  renderWithProviders(<SettingsImportPage />);
  fireEvent.change(await screen.findByLabelText("Units/box"), { target: { value: "12" } });
};
const button = (name: string) => screen.getByRole("button", { name });
/** Presses Confirm and gives what it sent. */
const confirm = async () => {
  await waitFor(() => expect(button("Confirm")).toBeEnabled());
  fireEvent.click(button("Confirm"));
  const title = "Acme Cherry is set up";
  await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title })));
  return patch.mock.calls.filter(([url]) => url === "/import/resolution/p1/complete").at(-1)?.[1];
};
const saveSize = async () => {
  fireEvent.click(button("Save box size"));
  fireEvent.click(await screen.findByTestId("pack-reading-box"));
  await screen.findByText("Box size 12 is saved.");
};
const refusal = (code: string) =>
  Object.assign(new Error("Request failed"), { response: { status: 409, data: { code } } });

beforeEach(() => {
  jest.clearAllMocks();
  patch.mockImplementation(async (url: string, body: any) => {
    if (url !== "/products/p1") return { data: {} };
    if (!body.packReading) throw refusal("PACK_READING_REQUIRED");
    // The price is another one by now: an untouched field must take it, or Confirm writes the old one back.
    product = { ...product, unitsPerBox: 12, currentStock: "60", pricePerUnit: "75.00" };
    return { data: product };
  });
});

it("asks at a first size of a product with stock", async () => {
  await mount();
  expect(screen.getByText("5 in stock: boxes or pieces?")).toBeInTheDocument();
});

it("no stock, only a cost: it asks about the cost", async () => {
  await mount({ currentStock: "0", standardCost: "12" });
  expect(screen.getByText("Cost $12.00: for a box or for one piece?")).toBeInTheDocument();
});

it("no button when there is a size already", async () => {
  await mount({ unitsPerBox: 6 });
  expect(screen.queryByRole("button", { name: "Save box size" })).toBeNull();
});

it("not pressed: the same save as before, and the message says what the 5 now means", async () => {
  await mount();
  expect(await confirm()).toEqual({ pricePerUnit: 15, unitsPerBox: 12 });
  expect(patch).toHaveBeenCalledTimes(1);
  expect(toast.mock.calls.at(-1)[0].description).toBe(
    "Acme Cherry: stock stays 5 and now counts as pieces. If those were boxes, open Acme Cherry, clear Pieces per box, save, enter 12 again and choose Boxes.",
  );
});

it("the button, then Confirm: the untouched price field sends the saved price, and nothing is said about stock", async () => {
  await mount();
  await saveSize();
  expect(await confirm()).toEqual({ pricePerUnit: 75, unitsPerBox: 12 });
  expect(toast.mock.calls.at(-1)[0].description).toBeUndefined();
});

it("a price somebody typed stays typed", async () => {
  await mount();
  fireEvent.change(screen.getByLabelText("Sell price"), { target: { value: "20" } });
  await saveSize();
  expect(await confirm()).toEqual({ pricePerUnit: 20, unitsPerBox: 12 });
});

it("Boxes refused: Confirm still saves", async () => {
  await mount();
  patch.mockImplementation(async (url: string, body: any) => {
    if (url !== "/products/p1") return { data: {} };
    throw refusal(body.packReading ? "PRODUCT_IN_OPEN_COUNT" : "PACK_READING_REQUIRED");
  });
  fireEvent.click(button("Save box size"));
  fireEvent.click(await screen.findByTestId("pack-reading-box"));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
  expect(await confirm()).toEqual({ pricePerUnit: 15, unitsPerBox: 12 });
});

it("W-3422: 'One piece' at the button, then Confirm: 180.00 a box stays", async () => {
  await mount();
  patch.mockImplementation(async (url: string, body: any) => {
    if (url !== "/products/p1") return { data: {} };
    if (!body.packReading) throw refusal("PACK_READING_REQUIRED");
    const pricePerUnit = body.pricesPerPiece ? "180.00" : product.pricePerUnit;
    product = { ...product, unitsPerBox: 12, pricePerUnit };
    return { data: product };
  });
  fireEvent.click(button("Save box size"));
  fireEvent.click(await screen.findByRole("button", { name: "One piece: a box is $180.00" }));
  fireEvent.click(await screen.findByTestId("pack-reading-box"));
  await screen.findByText("Box size 12 is saved.");
  expect(await confirm()).toEqual({ pricePerUnit: 180, unitsPerBox: 12 });
});
