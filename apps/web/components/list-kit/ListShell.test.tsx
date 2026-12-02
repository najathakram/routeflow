import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { ListShell } from "./ListShell";
import { ListToolbar } from "./ListToolbar";

// SA-1300 (a): the frame and toolbar of a kit list. Each screen hands in its own header, filters,
// Columns control, export button, body, footnote and pager; the kit owns none of them.

describe("ListToolbar", () => {
  it("renders the search box and reports each change", () => {
    const onSearchChange = jest.fn();
    render(
      <ListToolbar search="ac" onSearchChange={onSearchChange} searchPlaceholder="Search notes" />,
    );
    const box = screen.getByRole("searchbox", { name: "Search notes" });
    expect(box).toHaveValue("ac");
    fireEvent.change(box, { target: { value: "acme" } });
    expect(onSearchChange).toHaveBeenCalledWith("acme");
  });

  it("places the screen's filters, Columns control and export button", () => {
    render(
      <ListToolbar
        search=""
        onSearchChange={jest.fn()}
        searchPlaceholder="Search"
        filters={<button type="button">Issued</button>}
        columns={<button type="button">Columns</button>}
        exportSlot={<button type="button">Export</button>}
      />,
    );
    for (const name of ["Issued", "Columns", "Export"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });
});

describe("ListShell", () => {
  it("renders header, toolbar, body, footnote and pager in order", () => {
    const { container } = render(
      <ListShell
        header={<h1>Credit notes</h1>}
        toolbar={<div>toolbar</div>}
        footnote={<span>footnote</span>}
        pager={<nav aria-label="Pages">pager</nav>}
      >
        <table>
          <tbody>
            <tr>
              <td>row</td>
            </tr>
          </tbody>
        </table>
      </ListShell>,
    );
    const text = container.textContent ?? "";
    const order = ["Credit notes", "toolbar", "row", "footnote", "pager"].map((t) =>
      text.indexOf(t),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("leaves out the footnote row when there is no footnote", () => {
    const { container } = render(
      <ListShell toolbar={<div>toolbar</div>}>
        <div>body</div>
      </ListShell>,
    );
    expect(container.querySelector(".border-t")).toBeNull();
    expect(screen.getByText("body")).toBeInTheDocument();
  });
});
