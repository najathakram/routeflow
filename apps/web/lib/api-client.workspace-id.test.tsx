/** W-2916: a new Workspace ID learned by the 401 retry is shown, and /login offers it after sign-out. */
import * as React from "react";
import { act, render, screen } from "@testing-library/react";
import axios from "axios";
import { apiClient } from "./api-client";
import { endStaffSession } from "./auth";
import { AuthProvider, useAuth } from "./auth-context";
import { OP_KEYS } from "./auth-keys";
import { readLastWorkspace, rememberLastWorkspace } from "./last-workspace";

const token = (tenantSlug: string) =>
  `h.${btoa(JSON.stringify({ sub: "u1", tenantSlug, exp: Date.now() / 1000 + 600 }))}.s`;

function Seen() {
  return <p>{useAuth().user?.tenantSlug}</p>;
}

it("follows the new ID in the page, the cookie and the sign-in page's remembered ID", async () => {
  localStorage.setItem(OP_KEYS.accessToken, token("acme-2"));
  localStorage.setItem(OP_KEYS.refreshToken, "r1");
  rememberLastWorkspace("acme-2");
  jest.spyOn(axios, "post").mockResolvedValue({
    data: {
      accessToken: token("acme"),
      refreshToken: "r2",
      user: { id: "u1", tenantSlug: "acme" },
    },
  });
  let refused = false;
  apiClient.defaults.adapter = async (config) => {
    if (config.url === "/orders" && !refused) {
      refused = true;
      throw Object.assign(new Error("401"), { config, response: { status: 401 } });
    }
    return { data: {}, status: 200, statusText: "OK", headers: {}, config };
  };
  render(
    <AuthProvider>
      <Seen />
    </AuthProvider>,
  );
  expect(screen.getByText("acme-2")).toBeInTheDocument();

  await act(() => apiClient.get("/orders"));

  expect(screen.getByText("acme")).toBeInTheDocument();
  expect(document.cookie).toContain("tenant-slug=acme");
  await endStaffSession();
  expect(readLastWorkspace()).toBe("acme");
});

it("takes a new ID another tab's refresh stored", () => {
  localStorage.setItem(OP_KEYS.accessToken, token("acme-2"));
  render(
    <AuthProvider>
      <Seen />
    </AuthProvider>,
  );

  localStorage.setItem(OP_KEYS.accessToken, token("acme"));
  act(() => void window.dispatchEvent(new StorageEvent("storage")));

  expect(screen.getByText("acme")).toBeInTheDocument();
});

it("leaves a dead session alone when only the branding read hit it", async () => {
  localStorage.setItem(OP_KEYS.accessToken, token("acme"));
  localStorage.setItem(OP_KEYS.refreshToken, "r1");
  jest.spyOn(axios, "post").mockRejectedValue({ response: { status: 401 } });
  apiClient.defaults.adapter = async (config) => {
    throw Object.assign(new Error("401"), { config, response: { status: 401 } });
  };

  await expect(
    apiClient.get("/tenants/me/config/branding", { quietAuth: true }),
  ).rejects.toBeDefined();

  expect(localStorage.getItem(OP_KEYS.refreshToken)).toBe("r1");
});
