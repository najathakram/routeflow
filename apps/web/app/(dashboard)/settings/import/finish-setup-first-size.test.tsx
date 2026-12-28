import * as React from "react";
import { act, cleanup, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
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
      if (url === "/import/resolution/incomplete") return { data: [product, ...others] };
      return { data: url === "/products/p1" ? product : [] };
    },
    patch: (...a: unknown[]) => patch(...a),
  },
}));

let others: object[] = [];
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
  await screen.findByText("Box size 12 is saved, stock is 60.");
};
/** The server says whether this save set the first size, and the stock the product holds. */
const complete = ({ unitsPerBox, pricePerUnit: typed }: any) => {
  const pricePerUnit = typed === undefined ? product.pricePerUnit : null;
  const first = { ...product, unitsPerBox, pricePerUnit };
  return { data: product.unitsPerBox ? {} : { firstSizes: [first] } };
};
const refusal = (code: string) =>
  Object.assign(new Error("Request failed"), { response: { status: 409, data: { code } } });

beforeEach(() => {
  jest.clearAllMocks();
  others = [];
  patch.mockImplementation(async (url: string, body: any) => {
    if (url !== "/products/p1") return complete(body);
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

it("no stock, only a cost, Confirm without the button: the message says so", async () => {
  await mount({ currentStock: "0", standardCost: "12" });
  await confirm();
  expect(toast.mock.calls.at(-1)[0].description).toMatch(
    /cost stay and now count .* choose A box\.$/,
  );
});

it("while a row's size is being saved only that row's Confirm is off", async () => {
  await mount();
  others = [{ ...product, id: "p2", name: "Acme Lime" }];
  cleanup();
  renderWithProviders(<SettingsImportPage />);
  const [box] = await screen.findAllByLabelText("Units/box");
  fireEvent.change(box, { target: { value: "12" } });
  let finish = () => {};
  patch.mockImplementation(
    () => new Promise((done) => (finish = () => done({ data: { ...product, unitsPerBox: 12 } }))),
  );
  const confirms = () => screen.getAllByRole<HTMLButtonElement>("button", { name: "Confirm" });
  const off = () => confirms().map((b) => b.disabled);
  expect(off()).toEqual([false, false]);
  fireEvent.click(button("Save box size"));
  await waitFor(() => expect(patch).toHaveBeenCalled());
  await waitFor(() => expect(off()).toEqual([true, false]));
  await act(async () => finish());
  await waitFor(() => expect(off()).toEqual([false, false]));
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

it("the price field emptied: Confirm sends no price, so the message also says what the price now buys", async () => {
  await mount();
  fireEvent.change(screen.getByLabelText("Sell price"), { target: { value: "" } });
  expect(await confirm()).toEqual({ unitsPerBox: 12 });
  expect(toast.mock.calls.at(-1)[0].description).toMatch(
    /choose Boxes\.\nAcme Cherry: \$15\.00 is now the price of a box of 12\. If it was/,
  );
});

it("the button, then Confirm: the untouched price field sends the saved price, and nothing is said about stock", async () => {
  await mount();
  await saveSize();
  expect(await confirm()).toEqual({ pricePerUnit: 75, unitsPerBox: 12 });
  expect(toast.mock.calls.at(-1)[0].description).toBeUndefined();
});

it("a colleague set 12 and answered Boxes meanwhile: Confirm says nothing about stock", async () => {
  await mount();
  product = { ...product, unitsPerBox: 12, currentStock: "60" };
  expect(await confirm()).toEqual({ pricePerUnit: 15, unitsPerBox: 12 });
  expect(toast.mock.calls.at(-1)[0].description).toBeUndefined();
});

it("the line takes the whole row, after Confirm: on a phone Confirm stays on the card", async () => {
  await mount();
  const line = button("Save box size").parentElement!;
  expect(line).toHaveClass("col-span-full");
  const after = button("Confirm").compareDocumentPosition(line);
  expect(after & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
