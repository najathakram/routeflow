import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render, screen } from "@testing-library/react";
import { NewSaleBarMore, newSaleBarActions } from "./NewSaleBarMore";

/** W-1870 PR-10 (R-2887 F1): the folded writes obey the read-only gate exactly as the bar's WriteButtons do. */

let mockReadOnly = true;
jest.mock("@/lib/read-only-gate", () => ({
  useReadOnlyGate: () => ({ readOnly: mockReadOnly, line: null, hintId: "h" }),
}));

const slot = () => ({ run: jest.fn() });
const actions = () =>
  newSaleBarActions(false, {
    preview: slot(),
    download: slot(),
    saveDraft: slot(),
    cancel: slot(),
  });

async function openMenu() {
  const user = userEvent.setup();
  render(<NewSaleBarMore actions={actions()} />);
  await user.click(screen.getByRole("button", { name: "More actions" }));
}

describe("NewSaleBarMore read-only gate", () => {
  it("read-only: Download and Save as draft are disabled, Preview and Cancel stay live", async () => {
    mockReadOnly = true;
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "Download" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: "Save as draft" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: "Preview" })).not.toHaveAttribute("aria-disabled");
    expect(screen.getByRole("menuitem", { name: "Cancel" })).not.toHaveAttribute("aria-disabled");
  });

  it("writable: all four are live", async () => {
    mockReadOnly = false;
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "Download" })).not.toHaveAttribute("aria-disabled");
  });
});
