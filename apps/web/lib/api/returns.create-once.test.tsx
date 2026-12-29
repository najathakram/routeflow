import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { useCreateReturn, type CreateReturnDto } from "./returns";

/**
 * W-3465: "Create return" sent again after a lost answer is one return. The stand-in answers like `POST /returns`: a key
 * it has seen gets the return saved under it, whatever the body; anything else is a new return.
 */
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { post: (...a: unknown[]) => mockPost(...a) },
}));

type Saved = { id: string; qty: number };
let saved: Saved[] = [];
let seen: Map<string, Saved>;
/** What happens to the next answer: it arrives, gets lost after the save, or the save is refused. */
let next: "arrives" | "lost" | "refused" = "arrives";

beforeEach(() => {
  saved = [];
  seen = new Map();
  next = "arrives";
  mockPost.mockReset();
  mockPost.mockImplementation(
    async (_url: string, dto: any, config?: { headers?: Record<string, string> }) => {
      const now = next;
      next = "arrives";
      if (now === "refused") throw { response: { status: 400, data: { message: "refused" } } };
      const key = config?.headers?.["Idempotency-Key"];
      let row = key ? seen.get(key) : undefined;
      if (!row) {
        row = { id: `r${saved.length + 1}`, qty: dto.items[0].qty };
        saved.push(row);
        if (key) seen.set(key, row);
      }
      if (now === "lost") throw new Error("Network Error");
      return { data: row };
    },
  );
});

const dto = (qty: number): CreateReturnDto => ({
  customerId: "c1",
  orderId: "o1",
  reason: "DAMAGED",
  items: [{ productId: "p1", qty }],
});

function form() {
  const qc = new QueryClient();
  const refresh = jest.spyOn(qc, "invalidateQueries");
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: qc }, children);
  const { result, rerender } = renderHook(({ open }) => useCreateReturn(open), {
    wrapper,
    initialProps: { open: true },
  });
  const reopen = () => [false, true].forEach((open) => rerender({ open }));
  const press = async (qty: number, answer: typeof next = "arrives") => {
    next = answer;
    let out: unknown;
    await act(async () => {
      out = await result.current.mutateAsync(dto(qty)).catch(() => "failed");
    });
    return out;
  };
  return { press, refresh, reopen };
}

describe("useCreateReturn: one press, one return (W-3465)", () => {
  it("the same form again after a lost answer: 1 return, and the second press shows it", async () => {
    const { press } = form();
    expect(await press(3, "lost")).toBe("failed");
    expect(await press(3)).toEqual({ id: "r1", qty: 3 });
    expect(saved).toHaveLength(1);
  });

  it("the same form entered again in a newly opened window, after a lost answer nobody pressed again: 2 returns", async () => {
    const { press, reopen } = form();
    await press(3, "lost");
    reopen();
    expect(await press(3)).toEqual({ id: "r2", qty: 3 });
    expect(saved).toHaveLength(2);
  });

  it("a changed form after an answer: 2 returns", async () => {
    const { press } = form();
    await press(3);
    await press(5);
    expect(saved.map((r) => r.qty)).toEqual([3, 5]);
  });

  it("the same form again after an answer is a second return, as asked", async () => {
    const { press } = form();
    await press(3);
    await press(3);
    expect(saved).toHaveLength(2);
  });

  it("a changed form after a lost answer is never answered with the old one", async () => {
    const { press } = form();
    await press(3, "lost");
    expect(await press(5)).toMatchObject({ qty: 5 });
  });

  it("a refusal saves nothing, and the next press saves", async () => {
    const { press } = form();
    await press(3, "refused");
    expect(await press(3)).toMatchObject({ qty: 3 });
    expect(saved).toHaveLength(1);
  });

  it("a lost answer refreshes the list too, so a return that was saved shows", async () => {
    const { press, refresh } = form();
    await press(3, "lost");
    expect(refresh).toHaveBeenCalledWith({ queryKey: ["returns"] });
  });
});
