import * as React from "react";
import { render, screen } from "@/test-utils/render";
import { AnchoredPopover } from "./AnchoredPopover";

describe("AnchoredPopover role", () => {
  const anchor = () => {
    const a = document.createElement("button");
    document.body.appendChild(a);
    return a;
  };

  it("is a dialog by default", () => {
    render(
      <AnchoredPopover anchor={anchor()} onClose={jest.fn()} label="Pop">
        <p>body</p>
      </AnchoredPopover>,
    );
    expect(screen.getByRole("dialog", { name: "Pop" })).toBeTruthy();
  });

  it("is a menu when role is menu", () => {
    render(
      <AnchoredPopover anchor={anchor()} onClose={jest.fn()} label="Pop" role="menu">
        <p>body</p>
      </AnchoredPopover>,
    );
    expect(screen.getByRole("menu", { name: "Pop" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
