import * as React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditSheet } from "./EditSheet";

/**
 * The page-level effect also refocuses Edit dashboard when edit mode ends, so a page test cannot tell whether the sheet's
 * own focus return works. This one opens the sheet with nothing focused (as when its opener has unmounted) and closes it.
 */
function Harness({ withOpener }: { withOpener: boolean }) {
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => setOpen(true), []);
  return (
    <>
      <button data-edit-open>Edit dashboard</button>
      <EditSheet
        open={open}
        onClose={() => setOpen(false)}
        title="Edit dashboard"
        side="bottom"
        opener={
          withOpener ? () => document.querySelector<HTMLElement>("[data-edit-open]") : undefined
        }
      >
        <p>Body</p>
      </EditSheet>
    </>
  );
}

describe("EditSheet focus return", () => {
  it("Esc returns focus to the opener when the opening control no longer has it", async () => {
    render(<Harness withOpener />);
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit dashboard" })),
    );
  });

  it("control: with no opener given, focus is not returned (so the test above needs the fix)", async () => {
    render(<Harness withOpener={false} />);
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "Edit dashboard" }));
  });
});
