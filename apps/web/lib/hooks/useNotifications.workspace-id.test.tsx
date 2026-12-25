/** W-2916: the bell's saved list belongs to the business, not to its ID text. */
import * as React from "react";
import { renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { OP_KEYS } from "../auth-keys";
import { useNotifications } from "./useNotifications";

jest.mock("@/components/tenant-provider", () => ({ useTenant: () => ({ slug: "acme-2" }) }));
jest.mock("@/lib/socket", () => ({ connectSocket: () => ({ on: jest.fn(), off: jest.fn() }) }));

it("shows the signed-in business's list, not the one saved under the ID text", () => {
  const claims = { tenantId: "A", exp: 4e9 };
  localStorage.setItem(OP_KEYS.accessToken, `h.${btoa(JSON.stringify(claims))}.s`);
  const saved = (title: string) => JSON.stringify([{ id: title, title, read: false }]);
  localStorage.setItem("rf_notifications:A", saved("Ours"));
  localStorage.setItem("rf_notifications:acme-2", saved("Under the ID text"));

  const { result } = renderHook(() => useNotifications(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={createTestQueryClient()}>{children}</QueryClientProvider>
    ),
  });

  expect(result.current.notifications.map((n) => n.title)).toEqual(["Ours"]);
});
