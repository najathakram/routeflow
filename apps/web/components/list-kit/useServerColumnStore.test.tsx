import { act, renderHook } from "@testing-library/react";
import { useServerColumnStore } from "./useListKit";

const mutate = jest.fn();
let prefs: { data?: Record<string, string>; isPending: boolean } = { data: {}, isPending: false };
jest.mock("@/lib/api/users", () => ({
  usePreferences: () => prefs,
  useSavePreferences: () => ({ mutate }),
}));

describe("useServerColumnStore (W-1374 P-61c)", () => {
  beforeEach(() => {
    mutate.mockClear();
    prefs = { data: {}, isPending: false };
  });

  it("reads the stored JSON for its screen, and nothing hidden when none is stored", () => {
    prefs = {
      data: { "list.invoices": '{"v":1,"hidden":["email"],"views":[]}' },
      isPending: false,
    };
    const { result } = renderHook(() => useServerColumnStore("invoices"));
    expect(result.current.value).toBe('{"v":1,"hidden":["email"],"views":[]}');
    prefs = { data: {}, isPending: false };
    const empty = renderHook(() => useServerColumnStore("invoices"));
    expect(empty.result.current.value).toBeUndefined();
  });

  it("save shows at once and PATCHes the v1 JSON under list.<screen>", () => {
    const { result } = renderHook(() => useServerColumnStore("customers"));
    jest.useFakeTimers();
    act(() => result.current.save(["email"]));
    act(() => result.current.save(["phone"]));
    expect(mutate).not.toHaveBeenCalled();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    jest.useRealTimers();
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate).toHaveBeenCalledWith(
      { "list.customers": '{"v":1,"hidden":["phone"],"views":[]}' },
      expect.objectContaining({ onError: expect.any(Function) }),
    );
    expect(result.current.value).toEqual({ v: 1, hidden: ["phone"], views: [] });
  });

  it("leaving the page sends the pending choice once, with the latest value", () => {
    const { result, unmount } = renderHook(() => useServerColumnStore("invoices"));
    act(() => result.current.save(["email"]));
    act(() => result.current.save(["phone"]));
    expect(mutate).not.toHaveBeenCalled();
    unmount();
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0]).toEqual({
      "list.invoices": '{"v":1,"hidden":["phone"],"views":[]}',
    });
  });

  it("a refused save goes back to what the server holds and reports the error", () => {
    const held = '{"v":1,"hidden":["email"],"views":[]}';
    prefs = { data: { "list.invoices": held }, isPending: false };
    const { result } = renderHook(() => useServerColumnStore("invoices"));
    jest.useFakeTimers();
    act(() => result.current.save(["phone"]));
    act(() => {
      jest.advanceTimersByTime(400);
    });
    jest.useRealTimers();
    expect(result.current.value).toEqual({ v: 1, hidden: ["phone"], views: [] });
    act(() => mutate.mock.calls[0][1].onError());
    expect(result.current.value).toBe(held);
    expect(result.current.saveError).toBe(true);
    act(() => result.current.clearSaveError?.());
    expect(result.current.saveError).toBe(false);
  });

  it("a refusal of an old write does not undo a newer pending choice", () => {
    const { result } = renderHook(() => useServerColumnStore("invoices"));
    jest.useFakeTimers();
    act(() => result.current.save(["phone"]));
    act(() => {
      jest.advanceTimersByTime(400);
    });
    act(() => result.current.save(["email"]));
    act(() => mutate.mock.calls[0][1].onError());
    jest.useRealTimers();
    expect(result.current.value).toEqual({ v: 1, hidden: ["email"], views: [] });
    expect(result.current.saveError).toBe(false);
  });

  it("a new save clears an earlier failure", () => {
    const { result } = renderHook(() => useServerColumnStore("invoices"));
    jest.useFakeTimers();
    act(() => result.current.save(["phone"]));
    act(() => {
      jest.advanceTimersByTime(400);
    });
    act(() => mutate.mock.calls[0][1].onError());
    expect(result.current.saveError).toBe(true);
    act(() => result.current.save(["email"]));
    jest.useRealTimers();
    expect(result.current.saveError).toBe(false);
  });
});
