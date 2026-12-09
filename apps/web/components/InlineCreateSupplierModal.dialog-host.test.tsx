import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { Modal } from "@routeflow/ui/web";
import { SupplierSelect } from "@/components/SupplierSelect";

/**
 * #5315 fix round (R-2722 / R-2723): the inline "New supplier" window inside a Radix Modal host (the New
 * supplier bill dialog). Radix sets body pointer-events none and traps focus in the dialog, so the window must
 * portal INTO the dialog, not to <body>; and Escape closes only the window, never the bill dialog.
 */

const mockCreate = jest.fn();
jest.mock("@/lib/api/suppliers", () => ({
  useCreateSupplier: () => ({ mutate: mockCreate, isPending: false }),
}));

const NEW_SUPPLIER = { id: "s-new", name: "Acme Foods" };

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockImplementation((_payload, opts) => opts?.onSuccess?.(NEW_SUPPLIER));
});

function renderHost(hostSubmit = jest.fn((e: React.FormEvent) => e.preventDefault())) {
  const onClose = jest.fn();
  function Host() {
    const [v, setV] = React.useState("");
    const [note, setNote] = React.useState("");
    return (
      <Modal open onClose={onClose} title="New supplier bill">
        <form onSubmit={hostSubmit}>
          <input aria-label="Bill note" value={note} onChange={(e) => setNote(e.target.value)} />
          <SupplierSelect
            value={v}
            onChange={setV}
            suppliers={[{ id: "s-new", name: "Acme Foods" }]}
          />
          <output data-testid="picked">{v}</output>
        </form>
      </Modal>
    );
  }
  renderWithProviders(<Host />);
  return { hostSubmit, onClose };
}

describe("inline new-supplier window inside a Radix Modal host", () => {
  it("renders inside the dialog and keeps focus in the name input while typing", async () => {
    renderHost();
    const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
    fireEvent.click(screen.getByTitle(/create a new supplier/i));
    const input = screen.getByPlaceholderText(/sysco foods/i);
    expect(dialog.contains(input)).toBe(true);
    input.focus();
    await userEvent.type(input, "Acme Foods");
    expect(document.activeElement).toBe(input);
    expect(input).toHaveValue("Acme Foods");
  });

  it("Escape closes only the supplier window; the host dialog stays open with its values", async () => {
    const { onClose } = renderHost();
    const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
    fireEvent.change(within(dialog).getByLabelText("Bill note"), {
      target: { value: "typed bill" },
    });
    fireEvent.click(screen.getByTitle(/create a new supplier/i));
    const input = screen.getByPlaceholderText(/sysco foods/i);
    input.focus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByPlaceholderText(/sysco foods/i)).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: /New supplier bill/ })).toBeInTheDocument();
    expect(screen.getByLabelText("Bill note")).toHaveValue("typed bill");
  });
});
