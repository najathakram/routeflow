/** W-2991: under the signed-out sheet Escape reaches nothing, and signing in never lands on a button. */
import * as React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axios from "axios";
import { Modal } from "@routeflow/ui/web";
import { renderWithProviders } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { OP_KEYS } from "@/lib/auth-keys";
import { AnchoredPopover } from "./AnchoredPopover";
import { InlineCreateProductModal } from "./InlineCreateProductModal";
import { InlineCreateSupplierModal } from "./InlineCreateSupplierModal";
import { ReAuthProvider } from "./ReAuthProvider";
import { ScanOrderScreen } from "@/app/(dashboard)/orders/_components/scan/ScanOrderScreen";

jest.mock("@/lib/i18n", () => ({
  ...jest.requireActual("@/lib/i18n"),
  useI18n: () => ({ t: (key: string) => key }),
}));
jest.mock("@/app/(dashboard)/orders/_components/scan/useContinuousScanCamera", () => ({
  useContinuousScanCamera: () => ({ videoRef: { current: null }, error: null }),
}));
jest.mock("@/lib/api/suppliers", () => ({
  useCreateSupplier: () => ({ mutate: jest.fn(), isPending: false }),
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

it.each([
  ["the field used last", true],
  ["the window when no field was used", false],
])("after signing in the cursor goes to %s, never the button", async (_what, typed) => {
  const press = jest.fn();
  app(
    <Modal open onClose={jest.fn()} title="New thing">
      <input aria-label="thing name" />
      <button onClick={press}>Save</button>
    </Modal>,
  );
  const user = userEvent.setup();
  const name = screen.getByRole("textbox", { name: "thing name" });
  // Radix focuses the first field as the window opens: stand on the window itself for "no field used".
  if (typed) await user.type(name, "typed");
  else name.remove();
  await user.click(screen.getByRole("button", { name: "Save" }));

  const { answer } = await sessionEnds();
  await signIn(user, answer);
  const target = typed ? name : screen.getByRole("dialog", { name: "New thing" });
  await waitFor(() => expect(target).toHaveFocus());
  press.mockClear();
  fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true }); // held
  await user.keyboard("{Enter}"); // and pressed again
  expect(press).not.toHaveBeenCalled();
});
