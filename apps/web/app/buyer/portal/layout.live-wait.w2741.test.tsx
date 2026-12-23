import * as React from "react";
import axios from "axios";
import { act, renderWithProviders, screen } from "@/test-utils/render";
import { BUYER_KEYS } from "@/lib/auth-keys";

/** W-2741: the REAL notifications hook and socket client under a provider that waits for the server. */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/buyer/portal/acme/orders",
}));
jest.mock("@/lib/buyer-cart", () => ({ useBuyerCart: () => ({ totalQty: 0 }) }));
jest.mock("@/lib/api/buyer", () => ({ useBuyerExpiringAuthorizations: () => ({ data: [] }) }));

type Handler = () => void;
let sockets: Map<string, Handler>[];
const mockIo = jest.fn();
jest.mock("socket.io-client", () => ({ io: (...args: unknown[]) => mockIo(...args) }));

import BuyerPortalLayout from "./layout";

const seg = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, "");
const access = (inSeconds: number) =>
  `${seg({ alg: "none" })}.${seg({ sub: "b1", email: "b@example.com", type: "BUYER", exp: Math.floor(Date.now() / 1000) + inSeconds })}.sig`;
const wait = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
const banner = () => screen.queryByText(/live updates have stopped/i);

beforeEach(() => {
  jest.useFakeTimers();
  localStorage.clear();
  sockets = [];
  mockIo.mockReset();
  mockIo.mockImplementation(() => {
    const on = new Map<string, Handler>();
    sockets.push(on);
    return {
      connected: false,
      active: true,
      on: (event: string, h: Handler) => on.set(event, h),
      off: jest.fn(),
      connect: jest.fn(),
      disconnect: jest.fn(),
      removeAllListeners: jest.fn(),
    };
  });
  localStorage.setItem(BUYER_KEYS.accessToken, access(-60));
  localStorage.setItem(BUYER_KEYS.refreshToken, "old");
  jest.spyOn(axios, "get").mockResolvedValue({ data: [] });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it("no live connection while the page waits; one after it, without the expired banner", async () => {
  const post = jest
    .spyOn(axios, "post")
    .mockRejectedValue(Object.assign(new Error("Network Error"), { request: {} }));
  renderWithProviders(
    <BuyerPortalLayout>
      <p>portal page</p>
    </BuyerPortalLayout>,
  );
  await wait(2_000);
  const duringWait = mockIo.mock.calls.length;
  // A socket opened on the old token is refused, and its one renewal gets no answer either.
  await act(async () => sockets.forEach((on) => on.get("connect_error")?.()));
  post.mockResolvedValue({
    data: {
      accessToken: access(900),
      refreshToken: "r2",
      buyer: { id: "b1", email: "b@example.com", name: "Sample Buyer" },
    },
  });
  await wait(4_000);
  expect(screen.getByText("portal page")).toBeInTheDocument();
  expect(banner()).toBeNull();
  expect(duringWait).toBe(0);
  expect(mockIo).toHaveBeenCalledTimes(1);
});
