import { act, renderHook } from "@testing-library/react";
import { useUrlPage } from "./useUrlPage";

/**
 * A new search starts at page 1. useUrlSearch drops `page` from the live URL with a shallow replaceState, and
 * useSearchParams only catches up a render later, so for one render a list asked for the NEW search on the OLD page
 * (search from page 2: a false "No ... found"). The page a list queries with is tied to the search it was chosen under.
 */
const mockReplace = jest.fn();
let mockSearch = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace }),
  usePathname: () => "/customers",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

beforeEach(() => {
  mockReplace.mockClear();
  mockSearch = "";
  window.history.replaceState(null, "", "/customers");
});

describe("useUrlPage tied to the search", () => {
  it("a page chosen under one search is not asked for under the next, even while the URL still says page=2", () => {
    mockSearch = "search=a&page=2";
    window.history.replaceState(null, "", `/customers?${mockSearch}`);
    const { result, rerender } = renderHook(({ scope }) => useUrlPage("page", scope), {
      initialProps: { scope: "a" },
    });
    expect(result.current[0]).toBe(2);
    // the debounced search changes; the URL snapshot the hook reads still carries page=2
    rerender({ scope: "b" });
    expect(result.current[0]).toBe(1);
  });

  it("a reload on ?search=a&page=3 keeps page 3", () => {
    mockSearch = "search=a&page=3";
    window.history.replaceState(null, "", `/customers?${mockSearch}`);
    const { result } = renderHook(() => useUrlPage("page", "a"));
    expect(result.current[0]).toBe(3);
  });

  it("a page the user picks under the new search is honoured", () => {
    mockSearch = "search=a&page=2";
    window.history.replaceState(null, "", `/customers?${mockSearch}`);
    const { result, rerender } = renderHook(({ scope }) => useUrlPage("page", scope), {
      initialProps: { scope: "a" },
    });
    rerender({ scope: "b" });
    expect(result.current[0]).toBe(1);
    act(() => result.current[1](3));
    mockSearch = "search=b&page=3";
    rerender({ scope: "b" });
    expect(result.current[0]).toBe(3);
  });

  it("without a scope it reads the URL as before", () => {
    mockSearch = "page=4";
    const { result } = renderHook(() => useUrlPage());
    expect(result.current[0]).toBe(4);
  });
});
