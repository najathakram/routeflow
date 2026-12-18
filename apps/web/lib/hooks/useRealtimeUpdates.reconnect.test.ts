/**
 * #1535: events missed while the socket was down are never replayed, so a tab that dropped and came
 * back showed stale routes, orders and invoices until the user reloaded. On a RE-connect (never the
 * first connect) the hook invalidates the realtime query roots once. Fixtures are placeholders.
 */
import * as React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@routeflow/ui/web";
import { useRealtimeUpdates } from "./useRealtimeUpdates";
import { OP_KEYS } from "../auth-keys";

type Handler = (...args: unknown[]) => void;

function createFakeSocket() {
  const handlers = new Map<string, Handler[]>();
  return {
    connected: false,
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    off(event: string, handler?: Handler) {
      handlers.set(event, handler ? (handlers.get(event) ?? []).filter((h) => h !== handler) : []);
    },
    emit(event: string, ...args: unknown[]) {
      for (const handler of handlers.get(event) ?? []) handler(...args);
    },
    count(event: string) {
      return (handlers.get(event) ?? []).length;
    },
  };
}

let fakeSocket = createFakeSocket();

jest.mock("../socket", () => ({
  connectSocket: () => fakeSocket,
  disconnectSocket: () => {},
}));

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(ToastProvider, null, children),
    );
  };
}

function keysOf(spy: jest.SpyInstance): string[] {
  return spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown[] }).queryKey));
}

beforeEach(() => {
  fakeSocket = createFakeSocket();
  localStorage.clear();
  localStorage.setItem(OP_KEYS.accessToken, "tok");
});

describe("useRealtimeUpdates reconnect catch-up (#1535)", () => {
  it("the first connect refetches nothing", async () => {
    const client = new QueryClient();
    const spy = jest.spyOn(client, "invalidateQueries");
    renderHook(() => useRealtimeUpdates(), { wrapper: makeWrapper(client) });
    await waitFor(() => expect(fakeSocket.count("connect")).toBe(1));

    fakeSocket.emit("connect");

    expect(spy).not.toHaveBeenCalled();
  });

  it("a reconnect invalidates the realtime roots once, and each further reconnect once more", async () => {
    const client = new QueryClient();
    const spy = jest.spyOn(client, "invalidateQueries");
    renderHook(() => useRealtimeUpdates(), { wrapper: makeWrapper(client) });
    await waitFor(() => expect(fakeSocket.count("connect")).toBe(1));

    fakeSocket.emit("connect"); // first connect
    fakeSocket.emit("disconnect", "transport close");
    fakeSocket.emit("connect"); // reconnect

    const first = keysOf(spy);
    for (const root of ["routes", "orders", "dashboard", "drivers", "returns", "invoices"]) {
      expect(first.filter((k) => k === JSON.stringify([root]))).toHaveLength(1);
    }

    spy.mockClear();
    fakeSocket.emit("connect"); // second reconnect
    expect(keysOf(spy).filter((k) => k === JSON.stringify(["routes"]))).toHaveLength(1);
  });

  it("a socket that was already connected when the hook mounted refetches on its next connect", async () => {
    fakeSocket.connected = true;
    const client = new QueryClient();
    const spy = jest.spyOn(client, "invalidateQueries");
    renderHook(() => useRealtimeUpdates(), { wrapper: makeWrapper(client) });
    await waitFor(() => expect(fakeSocket.count("connect")).toBe(1));

    fakeSocket.emit("connect");

    expect(keysOf(spy)).toContain(JSON.stringify(["routes"]));
  });

  it("unmount removes only its own connect listener", async () => {
    const client = new QueryClient();
    const { unmount } = renderHook(() => useRealtimeUpdates(), { wrapper: makeWrapper(client) });
    await waitFor(() => expect(fakeSocket.count("connect")).toBe(1));
    const other = jest.fn();
    fakeSocket.on("connect", other); // socket.ts's own connect listener must survive

    unmount();

    expect(fakeSocket.count("connect")).toBe(1);
  });
});
