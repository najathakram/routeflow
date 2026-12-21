import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { PasteListDialog } from "./PasteListDialog";

/** W-2475: what the operator sees before they confirm. */
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/billing", () => ({
  useSubscription: () => ({
    isSuccess: true,
    isError: false,
    data: { flags: ["flag.units_v1"] },
    refetch: jest.fn(),
  }),
}));
const mockFetchUnits = jest.fn();
jest.mock("@/lib/api/product-units", () => ({
  UNITS_FLAG: "flag.units_v1",
  productUnitsKey: (id: string) => ["product-units", id],
  fetchProductUnits: (id: string) => mockFetchUnits(id),
}));

const chips = {
  id: "p1",
  name: "Acme Chips",
  sku: "ACME-100",
  unitSku: null,
  barcode: null,
  barcodes: [],
  unit: "case",
  unitsPerBox: 12,
  pricePerUnit: "30.00",
  isActive: true,
};
const soda = { ...chips, id: "p2", name: "Acme Soda", sku: "ACME-200" };
const PIECE_DEFAULT = {
  id: "u1",
  label: "Piece",
  factorToBase: 1,
  price: null,
  priceTier2: null,
  priceTier3: null,
  priceTier4: null,
  priceTier5: null,
  isDefaultSelling: true,
  sortOrder: 0,
};

function Harness(props: {
  initial: string;
  resolve: (code: string) => Promise<unknown>;
  addLine?: jest.Mock;
  onClose?: jest.Mock;
  onAdded?: jest.Mock;
  debounceMs?: number;
}) {
  const [text, setText] = React.useState(props.initial);
  return (
    <>
      <output data-testid="text">{text}</output>
      <PasteListDialog
        open
        text={text}
        onTextChange={setText}
        onClose={props.onClose ?? jest.fn()}
        addLine={(props.addLine ?? jest.fn(() => ({ created: true }))) as never}
        tierFor={() => 1}
        lines={[]}
        onAdded={props.onAdded ?? jest.fn()}
        resolveCode={props.resolve as never}
        debounceMs={props.debounceMs ?? 0}
      />
    </>
  );
}
const found = (p: unknown) => Promise.resolve({ product: p, source: "sku" });

beforeEach(() => {
  jest.clearAllMocks();
  mockFetchUnits.mockResolvedValue([PIECE_DEFAULT]);
});

describe("PasteListDialog", () => {
  it("each matched row shows the product name, its stored SKU, the field that matched and the unit text", async () => {
    renderWithProviders(<Harness initial="ACME-100, 3" resolve={() => found(chips)} />);
    expect(await screen.findByText("Acme Chips")).toBeInTheDocument();
    expect(
      screen.getByText(/ACME-100/, { selector: "[data-testid='row-sku']" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Matched on SKU")).toBeInTheDocument();
    expect(screen.getByText("3 boxes")).toBeInTheDocument();
  });

  it("Add is disabled while a row is checking; its label counts ready rows; the usual-unit line never disables it", async () => {
    let release!: (v: unknown) => void;
    const resolve = (code: string) =>
      code === "ACME-100" ? found(chips) : new Promise((r) => (release = r));
    renderWithProviders(<Harness initial={"ACME-100, 3\nACME-200, 2"} resolve={resolve} />);
    expect(screen.getByText("Checking 2 codes…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Nothing to add|Add \d+ lines?/ })).toBeDisabled();
    release({ product: soda, source: "sku" });
    const add = await screen.findByRole("button", { name: "Add 2 lines" });
    await waitFor(() => expect(add).toBeEnabled());
    // both are packs of a product usually sold by the piece
    expect(
      await screen.findByText(
        "2 rows add full packs of products usually sold in another unit. Check them before you add.",
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Usual unit: Piece")).toHaveLength(2);
    expect(add).toBeEnabled();
  });

  it("Escape closes the dialog; Cancel keeps the text; a successful add clears it", async () => {
    const onClose = jest.fn();
    const addLine = jest.fn(() => ({ created: true }));
    renderWithProviders(
      <Harness
        initial="ACME-100, 3"
        resolve={() => found(chips)}
        onClose={onClose}
        addLine={addLine}
      />,
    );
    await screen.findByText("Acme Chips");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("text")).toHaveTextContent("ACME-100, 3");

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("text")).toHaveTextContent("ACME-100, 3");

    fireEvent.click(await screen.findByRole("button", { name: "Add 1 line" }));
    expect(addLine).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId("text")).toBeEmptyDOMElement());
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("the text box has its own name, apart from the dialog's title", async () => {
    renderWithProviders(<Harness initial="ACME-100, 3" resolve={() => found(chips)} />);
    await screen.findByText("Acme Chips");
    expect(screen.getByRole("textbox", { name: "SKU and quantity list" })).toBeInTheDocument();
  });

  it("Add stays disabled while the rows still show the text before the last edit", async () => {
    renderWithProviders(
      <Harness initial="ACME-100, 12" resolve={() => found(chips)} debounceMs={300} />,
    );
    const add = await screen.findByRole("button", { name: "Add 1 line" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.change(screen.getByPlaceholderText(/ACME-100, 3/), {
      target: { value: "ACME-100, 2" },
    });
    expect(screen.getByRole("button", { name: "Add 1 line" })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Add 1 line" })).toBeEnabled());
    expect(screen.getByText("2 boxes")).toBeInTheDocument();
  });

  it("announces the ready and not-added counts politely once checking ends", async () => {
    const resolve = (code: string) =>
      code === "ACME-100" ? found(chips) : Promise.resolve({ notFound: true });
    renderWithProviders(<Harness initial={"ACME-100, 3\nNOPE-1, 1"} resolve={resolve} />);
    const live = await screen.findByTestId("paste-announce");
    expect(live).toHaveAttribute("aria-live", "polite");
    await waitFor(() => expect(live).toHaveTextContent("1 ready to add, 1 not added"));
  });
});
