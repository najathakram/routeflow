import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { ColumnPicker } from "./ColumnPicker";
import type { ListKitColumn } from "./useListKit";

// SA-1300: the Columns control lists hideable columns only, offers Reset, and is not shown below
// `md`, where lists are cards (K12).

function installMatchMedia() {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("min-width"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

const COLUMNS: readonly ListKitColumn[] = [
  { id: "number", label: "Credit note", hideable: false },
  { id: "customer", label: "Customer", hideable: true },
  { id: "source", label: "Source", hideable: true },
];

beforeEach(installMatchMedia);

describe("ColumnPicker", () => {
  it("K12: the control sits in a wrapper that is hidden below md", () => {
    render(<ColumnPicker columns={COLUMNS} hidden={[]} onToggle={jest.fn()} onReset={jest.fn()} />);
    const button = screen.getByRole("button", { name: "Columns" });
    const wrapper = button.closest("[data-list-kit-columns]");
    expect(wrapper).toHaveClass("hidden", "md:inline-flex");
  });

  it("lists the hideable columns only, ticked when shown", () => {
    render(
      <ColumnPicker
        columns={COLUMNS}
        hidden={["source"]}
        onToggle={jest.fn()}
        onReset={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    expect(screen.queryByRole("checkbox", { name: "Credit note" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Customer" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Source" })).not.toBeChecked();
  });

  it("a tick calls onToggle with the column id, and Reset calls onReset", () => {
    const onToggle = jest.fn();
    const onReset = jest.fn();
    render(
      <ColumnPicker columns={COLUMNS} hidden={["source"]} onToggle={onToggle} onReset={onReset} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Customer" }));
    expect(onToggle).toHaveBeenCalledWith("customer");
    fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("Reset is off when nothing is hidden", () => {
    render(<ColumnPicker columns={COLUMNS} hidden={[]} onToggle={jest.fn()} onReset={jest.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    expect(screen.getByRole("button", { name: "Reset to default" })).toBeDisabled();
  });

  it("renders nothing when no column can be hidden", () => {
    const { container } = render(
      <ColumnPicker columns={[COLUMNS[0]!]} hidden={[]} onToggle={jest.fn()} onReset={jest.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
