import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render, screen } from "@testing-library/react";
import { ToastProvider, useToast } from "@routeflow/ui/web";
import { EditSaveBar } from "./EditSaveBar";

/** W-2739: the Undo message of the last save closes when an edit page opens, so it never sits over Save changes. */
jest.mock("@/components/DraftDockSlot", () => ({ DraftDockSlot: () => null }));

function App({ id }: { id?: string }) {
  const { toast } = useToast();
  const [editing, setEditing] = React.useState(false);
  return (
    <>
      <button
        onClick={() =>
          toast({ id, title: "Invoice updated", action: { label: "Undo", onClick: jest.fn() } })
        }
      >
        save
      </button>
      <button onClick={() => setEditing(true)}>edit</button>
      {editing && (
        <EditSaveBar
          totalLabel="$44.00"
          primaryLabel="Save changes"
          onPrimary={jest.fn()}
          primaryLoading={false}
          primaryDisabled={false}
          cancelHref="/invoices/inv-1"
          cancelDisabled={false}
          notices={null}
          barRef={jest.fn()}
        />
      )}
    </>
  );
}

const saveThenEdit = async (id?: string) => {
  const user = userEvent.setup();
  render(
    <ToastProvider>
      <App id={id} />
    </ToastProvider>,
  );
  await user.click(screen.getByRole("button", { name: "save" }));
  expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "edit" }));
  expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
};

it("the save's Undo message is gone once the edit page is open", async () => {
  await saveThenEdit("invoice-save-undo");
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

it("any other message stays", async () => {
  await saveThenEdit();
  expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
});
