import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { ListPager, pagerSummary, pagerWindow } from "./ListPager";

// SA-1300 K13: the kit pager shows the same numbered buttons and the same "Showing x-y of n" text
// as the legacy pager (credit-notes/page.tsx, the pager block) for the same page, limit and total.

jest.mock("next/navigation", () => ({
  usePathname: () => "/credit-notes",
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ replace: jest.fn() }),
}));

// The legacy window, copied from the hand-written pager so a drift in either shows here.
function legacyWindow(page: number, totalPages: number): number[] {
  return Array.from({ length: Math.min(totalPages, 7) }, (_, i) => {
    const p = totalPages <= 7 ? i + 1 : page <= 4 ? i + 1 : page + i - 3;
    return p < 1 || p > totalPages ? null : p;
  }).filter((p): p is number => p !== null);
}

describe("ListPager (K13)", () => {
  it.each([
    [1, 1],
    [1, 5],
    [5, 7],
    [1, 12],
    [4, 12],
    [5, 12],
    [11, 12],
    [12, 12],
  ])("page %i of %i shows the legacy buttons", (page, totalPages) => {
    expect(pagerWindow(page, totalPages)).toEqual(legacyWindow(page, totalPages));
  });

  it("shows the legacy count line", () => {
    expect(pagerSummary(2, 20, 45, "credit notes")).toBe("Showing 21–40 of 45 credit notes");
    expect(pagerSummary(3, 20, 45, "credit notes")).toBe("Showing 41–45 of 45 credit notes");
    expect(pagerSummary(1, 20, 0, "credit notes")).toBe("No credit notes found");
  });

  it("renders the buttons, marks the current page and moves on a click", () => {
    const setPage = jest.fn();
    render(
      <ListPager page={2} setPage={setPage} limit={20} total={45} totalPages={3} noun="notes" />,
    );
    expect(screen.getByText("Showing 21–40 of 45 notes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "3" }));
    expect(setPage).toHaveBeenCalledWith(3);
  });

  it("shows no buttons for a single page", () => {
    render(
      <ListPager page={1} setPage={jest.fn()} limit={20} total={5} totalPages={1} noun="notes" />,
    );
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  });

  it("a page past the end lands on the last real page", () => {
    const setPage = jest.fn();
    render(
      <ListPager page={9} setPage={setPage} limit={20} total={45} totalPages={3} noun="notes" />,
    );
    expect(setPage).toHaveBeenCalledWith(3);
  });

  it("a new page size goes back to page 1", () => {
    const setPage = jest.fn();
    const onLimitChange = jest.fn();
    render(
      <ListPager
        page={2}
        setPage={setPage}
        limit={20}
        total={45}
        totalPages={3}
        noun="notes"
        limits={[10, 20, 50, 100]}
        onLimitChange={onLimitChange}
      />,
    );
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "50" } });
    expect(onLimitChange).toHaveBeenCalledWith(50);
    expect(setPage).toHaveBeenCalledWith(1);
  });

  it('labels the page size "Rows per page", the select\'s name too (SA-C words)', () => {
    render(
      <ListPager
        page={1}
        setPage={jest.fn()}
        limit={20}
        total={45}
        totalPages={3}
        noun="notes"
        limits={[10, 20, 50, 100]}
        onLimitChange={jest.fn()}
      />,
    );
    expect(screen.getByRole("combobox", { name: "Rows per page" })).toHaveValue("20");
    expect(screen.queryByText(/Per page:/)).toBeNull();
  });
});
