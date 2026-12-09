import * as React from "react";
import { render, screen } from "@testing-library/react";
import { Modal } from "@routeflow/ui";

/** W-1497 PR-C: the sheet placements of the house Modal (a class check; jsdom has no layout). */
function open(placement?: "center" | "right" | "bottom") {
  render(
    <Modal open onClose={() => {}} title="Example" placement={placement}>
      <p>Body</p>
    </Modal>,
  );
  return {
    dialog: screen.getByRole("dialog"),
    close: screen.getByRole("button", { name: "Close" }),
  };
}

describe("Modal sheet placements", () => {
  it("a bottom sheet has a 44 px close button", () => {
    expect(open("bottom").close.className).toMatch(/\bh-11\b.*\bw-11\b|\bw-11\b.*\bh-11\b/);
  });

  it("a right sheet has a 44 px close button and runs the full height (no 92vh cap)", () => {
    const { dialog, close } = open("right");
    expect(close.className).toMatch(/\bh-11\b/);
    expect(dialog.className).toContain("inset-y-0");
    expect(dialog.className).not.toContain("max-h-[92vh]");
  });

  it("the centred dialog is unchanged: a small close button and the 92vh cap", () => {
    const { dialog, close } = open();
    expect(close.className).not.toMatch(/\bh-11\b/);
    expect(dialog.className).toContain("max-h-[92vh]");
    expect(dialog.className).toContain("top-1/2");
  });
});
