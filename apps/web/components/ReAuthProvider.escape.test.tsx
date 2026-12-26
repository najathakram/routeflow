/** W-2991: under the signed-out sheet Escape reaches nothing, and signing in gives a window no button. */
import * as React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axios from "axios";
import { Modal } from "@routeflow/ui/web";
import { renderWithProviders } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { OP_KEYS } from "@/lib/auth-keys";
import { ProductsExportButton } from "@/app/(dashboard)/products/_components/ProductsExportButton";
import { ColumnPicker } from "@/components/list-kit/ColumnPicker";
import { AnchoredPopover } from "./AnchoredPopover";
import { InlineCreateProductModal } from "./InlineCreateProductModal";
import { InlineCreateSupplierModal } from "./InlineCreateSupplierModal";
import { MarginHint } from "./MarginHint";
import { ReAuthProvider } from "./ReAuthProvider";
import { ScanOrderScreen } from "@/app/(dashboard)/orders/_components/scan/ScanOrderScreen";

jest.mock("@/lib/i18n", () => ({
  ...jest.requireActual("@/lib/i18n"),
  useI18n: () => ({ t: (key: string) => key }),
}));
jest.mock("@/app/(dashboard)/orders/_components/scan/useContinuousScanCamera", () => ({
  useContinuousScanCamera: () => ({ videoRef: { current: null }, error: null }),
}));
const mockSave = jest.fn();
jest.mock("@/lib/api/suppliers", () => ({
  useCreateSupplier: () => ({ mutate: mockSave, isPending: false }),
}));
jest.mock("@/lib/api/cost-history", () => ({
  useCostHistory: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useCreateProduct: () => ({ mutate: jest.fn(), isPending: false }),
  useProducts: () => ({ data: { data: [] } }),
  useProductCategories: () => ({ data: [] }),
}));

const token = (exp: number) =>
  `h.${btoa(JSON.stringify({ sub: "userA", username: "acme-owner", exp }))}.s`;

/** The app's own path: a request is refused, the refresh is dead, api-client raises the sheet. */
async function sessionEnds() {
  const renewed = token(4e9);
  localStorage.setItem(OP_KEYS.accessToken, token(1));
  localStorage.setItem(OP_KEYS.refreshToken, "dead");
  jest.spyOn(axios, "post").mockRejectedValue({ response: { status: 401 } });
  apiClient.defaults.adapter = async (config) => {
    const ok = (data: unknown) => ({ data, status: 200, statusText: "OK", headers: {}, config });
    if (config.url === "/auth/login")
      return ok({ accessToken: renewed, refreshToken: "r2", user: {} });
    if (String(config.headers.Authorization) === `Bearer ${renewed}`) return ok("saved");
    throw Object.assign(new Error("401"), { config, response: { status: 401 } });
  };
  let answer!: Promise<unknown>;
  act(() => void (answer = apiClient.get("/products").then((r) => r.data)));
  await waitFor(() => expect(document.getElementById("reauth-pw")).toHaveFocus());
  return { answer };
}

async function signIn(user: ReturnType<typeof userEvent.setup>, answer: Promise<unknown>) {
  await user.keyboard("pw{Enter}");
  await expect(answer).resolves.toBe("saved");
  await waitFor(() => expect(document.getElementById("reauth-pw")).toBeNull());
}

const app = (ui: React.ReactElement) => {
  window.history.pushState({}, "", "/suppliers"); // a signed-in page
  return renderWithProviders(<ReAuthProvider>{ui}</ReAuthProvider>);
};

function Window({
  kind,
  onClose,
}: {
  kind: "supplier" | "product" | "notes";
  onClose: () => void;
}) {
  const [open, setOpen] = React.useState(true);
  const [anchor, setAnchor] = React.useState<HTMLElement | null>(null);
  const close = () => {
    onClose();
    setOpen(false);
  };
  if (kind === "supplier")
    return <InlineCreateSupplierModal isOpen={open} onClose={close} onCreated={jest.fn()} />;
  if (kind === "product")
    return <InlineCreateProductModal isOpen={open} onClose={close} onCreated={jest.fn()} />;
  return (
    <>
      <button ref={setAnchor}>Notes</button>
      {open && anchor && (
        <AnchoredPopover anchor={anchor} onClose={(r) => r === "escape" && close()} label="Notes">
          <textarea aria-label="note" />
        </AnchoredPopover>
      )}
    </>
  );
}

it.each([
  ["New supplier", "supplier", () => screen.getByPlaceholderText("e.g. Sysco Foods")],
  ["New product", "product", () => screen.getByPlaceholderText("e.g. Sourdough Bread")],
  ["the notes window", "notes", () => screen.getByRole("textbox", { name: "note" })],
] as const)("%s: Escape on the sheet keeps what was typed", async (_name, kind, field) => {
  const onClose = jest.fn();
  app(<Window kind={kind} onClose={onClose} />);
  const user = userEvent.setup();
  if (kind === "notes") await waitFor(() => expect(screen.getByRole("dialog")).toHaveFocus());
  await user.type(field(), "typed");

  const { answer } = await sessionEnds();
  await user.keyboard("{Escape}{Escape}");
  expect(onClose).not.toHaveBeenCalled();
  expect(document.getElementById("reauth-pw")).toBeInTheDocument();
  await signIn(user, answer);

  await waitFor(() => expect(field()).toHaveFocus());
  expect(field()).toHaveValue("typed");
  await user.keyboard("{Escape}"); // without the sheet, Escape closes the window as before
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("scan screen: Escape on the sheet does not bring the order window back over it", async () => {
  const onClose = jest.fn();
  // CreateOrderModal's wiring: the order window is closed while the scan screen is up.
  function Order() {
    const [scanning, setScanning] = React.useState(true);
    return (
      <>
        <Modal open={!scanning} onClose={jest.fn()} title="Create Order">
          order
        </Modal>
        <ScanOrderScreen
          open={scanning}
          onClose={() => {
            onClose();
            setScanning(false);
          }}
          lines={[]}
          renderLine={() => null}
          renderPriceEditor={() => null}
          resolveCode={async () => ({ kind: "unknown" }) as never}
          onUndo={jest.fn()}
          hasCustomer
        />
      </>
    );
  }
  app(<Order />);
  const user = userEvent.setup();
  const { answer } = await sessionEnds();
  await user.keyboard("{Escape}");
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog", { name: "Create Order" })).toBeNull();
  await signIn(user, answer);
  await user.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);
});

type User = ReturnType<typeof userEvent.setup>;

async function signInAgain(user: User) {
  const { answer } = await sessionEnds();
  await signIn(user, answer);
}

/** Enter held, then pressed again: what a person does right after unlocking. */
async function enterTwice(user: User) {
  fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true });
  await user.keyboard("{Enter}");
}

const theWindow = () => screen.getByRole("dialog", { name: "Bill" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });

it.each([
  ["a typed name, then a click on the title", () => screen.getByText("New supplier")],
  ["Save had the cursor", () => button("Create supplier")],
  ["Cancel had the cursor", () => button("Cancel")],
])("New supplier, %s: the window gets the cursor and Enter does nothing", async (what, leave) => {
  mockSave.mockClear();
  const onClose = jest.fn();
  // As in a bill window: the New supplier window portals into the dialog around its anchor.
  function Bill() {
    const [anchor, setAnchor] = React.useState<HTMLElement | null>(null);
    return (
      <Modal open onClose={jest.fn()} title="Bill">
        <div ref={setAnchor} />
        {anchor && (
          <InlineCreateSupplierModal
            isOpen
            anchor={anchor}
            onClose={onClose}
            onCreated={jest.fn()}
          />
        )}
      </Modal>
    );
  }
  app(<Bill />);
  const user = userEvent.setup();
  await user.type(screen.getByPlaceholderText("e.g. Sysco Foods"), "typed");
  if (what.startsWith("a typed")) await user.click(leave());
  else act(() => leave().focus());

  await signInAgain(user);
  await waitFor(() => expect(theWindow()).toHaveFocus());
  await enterTwice(user);
  expect(mockSave).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it("a field in a window gets the cursor back", async () => {
  app(
    <Modal open onClose={jest.fn()} title="Bill">
      <input aria-label="first" />
      <input aria-label="second" />
    </Modal>,
  );
  const user = userEvent.setup();
  const second = screen.getByRole("textbox", { name: "second" });
  await user.type(second, "typed");
  await signInAgain(user);
  await waitFor(() => expect(second).toHaveFocus());
});

const press = jest.fn((e: React.SyntheticEvent) => e.preventDefault());

// Only what Enter presses hands the cursor to the window; every other control gets it back.
it.each([
  ["a checkbox", "itself", <input key="c" type="checkbox" aria-label="it" />],
  ["a radio", "itself", <input key="r" type="radio" aria-label="it" />],
  ["a switch", "itself", <button key="s" role="switch" aria-checked="false" aria-label="it" />],
  ["a picker", "itself", <button key="p" role="combobox" aria-expanded="false" aria-label="it" />],
  ["a file field", "itself", <input key="f" type="file" aria-label="it" />],
  ["a text role", "itself", <div key="t" role="textbox" tabIndex={0} aria-label="it" />],
  ["a link", "the window", <a key="a" href="/x" aria-label="it" onClick={press} />],
  ["a submit input", "the window", <input key="i" type="submit" aria-label="it" onClick={press} />],
])("%s in a window: the cursor goes to %s", async (_what, goesTo, control) => {
  press.mockClear();
  app(
    <Modal open onClose={jest.fn()} title="Bill">
      <input aria-label="first" />
      {control}
    </Modal>,
  );
  const user = userEvent.setup();
  const it_ = screen.getByLabelText("it");
  act(() => it_.focus());
  await signInAgain(user);
  await waitFor(() => expect(goesTo === "itself" ? it_ : theWindow()).toHaveFocus());
  if (goesTo !== "itself") await enterTwice(user);
  expect(press).not.toHaveBeenCalled();
});

it("Columns: the box ticked last still takes Space after signing in", async () => {
  const onToggle = jest.fn();
  app(
    <ColumnPicker
      columns={[{ id: "city", label: "City", hideable: true }]}
      hidden={[]}
      onToggle={onToggle}
      onReset={jest.fn()}
    />,
  );
  const user = userEvent.setup();
  await user.click(button("Columns"));
  const city = screen.getByRole("checkbox", { name: "City" });
  await user.click(city);
  onToggle.mockClear();
  await signInAgain(user);
  await waitFor(() => expect(city).toHaveFocus());
  await user.keyboard(" ");
  expect(onToggle).toHaveBeenCalledWith("city");
});

it.each([
  [
    "the cost history",
    <MarginHint key="m" unitPrice={12} unitCost={5} floor={0.1} productId="p1" />,
    /cost \$/,
  ],
  ["Export", <ProductsExportButton key="e" total={3} filters={{}} />, /^Export/],
])("a page field with %s open keeps the cursor", async (_what, panel, opener) => {
  app(
    <>
      <input aria-label="search" />
      {panel}
    </>,
  );
  const user = userEvent.setup();
  await user.click(button(opener));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  const search = screen.getByRole<HTMLInputElement>("textbox", { name: "search" });
  act(() => search.focus()); // by keyboard: a click outside would close the cost history
  await user.keyboard("typ");
  await signInAgain(user);
  await waitFor(() => expect(search).toHaveFocus());
  await user.keyboard("ed");
  expect(search).toHaveValue("typed");
});

it("scan screen: Close keeps the cursor, the screen itself cannot take it", async () => {
  app(
    <ScanOrderScreen
      open
      onClose={jest.fn()}
      lines={[]}
      renderLine={() => null}
      renderPriceEditor={() => null}
      resolveCode={async () => ({ kind: "unknown" }) as never}
      onUndo={jest.fn()}
      hasCustomer
    />,
  );
  const user = userEvent.setup();
  const [close] = screen.getAllByRole("button", { name: /close|done/i });
  act(() => close.focus());
  await signInAgain(user);
  await waitFor(() => expect(close).toHaveFocus());
});

it.each([
  ["a field removed", "remove", -1],
  ["a field disabled", "disable", -1],
  ["a field removed from a window that cannot take focus", "remove", undefined],
] as const)("%s while signed out: the window gets the cursor", async (_what, fate, tabIndex) => {
  let change!: (to: "remove" | "disable") => void;
  function Page() {
    const [state, setState] = React.useState<"remove" | "disable">();
    change = setState;
    return (
      <div role="dialog" aria-label="Bill" tabIndex={tabIndex}>
        {state !== "remove" && <input aria-label="name" disabled={state === "disable"} />}
      </div>
    );
  }
  app(<Page />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("textbox", { name: "name" }));
  const { answer } = await sessionEnds();
  act(() => change(fate));
  await signIn(user, answer);
  await waitFor(() => expect(theWindow()).toHaveFocus());
});

it("two windows and nothing focused: the top one gets the cursor", async () => {
  app(
    <>
      <div role="dialog" aria-label="Under" tabIndex={-1} />
      <div role="dialog" aria-label="Bill" tabIndex={-1} />
    </>,
  );
  await signInAgain(userEvent.setup());
  await waitFor(() => expect(theWindow()).toHaveFocus());
});

it("a button on the page, outside any window, gets the cursor back as before", async () => {
  app(<button>Save</button>);
  const user = userEvent.setup();
  act(() => button("Save").focus());
  await signInAgain(user);
  await waitFor(() => expect(button("Save")).toHaveFocus());
});
