/** W-2916: the timeout sheet signs in to the session's own business, and resends only for the same person. */
import * as React from "react";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import axios from "axios";
import { apiClient } from "@/lib/api-client";
import { OP_KEYS } from "@/lib/auth-keys";
import { ReAuthProvider } from "./ReAuthProvider";

jest.mock("@/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const token = (sub: string, tenantId: string | null, exp = 1) =>
  `h.${btoa(JSON.stringify({ sub, tenantId, username: "acme-owner", tenantSlug: "acme-2", exp }))}.s`;

it.each([
  ["resends for the same person", "userA", { id: "new" }, "A"],
  ["never resends for a different person", "userB", undefined, "A"],
  ["names no business for a session that has none", "userA", { id: "new" }, null],
])("%s", async (_what, signedIn, saved, business) => {
  window.history.pushState({}, "", "/customers/new"); // a signed-in page
  const expired = token("userA", business);
  const renewed = token(signedIn as string, business, 4e9);
  localStorage.setItem(OP_KEYS.accessToken, expired);
  localStorage.setItem(OP_KEYS.refreshToken, "dead");
  document.cookie = "tenant-slug=acme-2";
  const saves: string[] = [];
  let signIn: Record<string, string> = {};
  const refuse = (config: unknown) =>
    Promise.reject(Object.assign(new Error("401"), { config, response: { status: 401 } }));
  jest.spyOn(axios, "post").mockRejectedValue({ response: { status: 401 } });
  apiClient.defaults.adapter = async (config) => {
    const ok = (data: unknown) => ({ data, status: 200, statusText: "OK", headers: {}, config });
    if (config.url === "/auth/login") {
      signIn = JSON.parse(config.data);
      return ok({ accessToken: renewed, refreshToken: "r2", user: { tenantSlug: "acme" } });
    }
    saves.push(String(config.headers.Authorization));
    return saves.at(-1) === `Bearer ${renewed}` ? ok({ id: "new" }) : refuse(config);
  };
  render(
    <ReAuthProvider>
      <p>page</p>
    </ReAuthProvider>,
  );
  let answer: unknown;
  let settled = false;
  act(() => {
    void apiClient
      .post("/customers", { businessName: "Acme buyer" })
      .then((r) => (answer = r.data))
      .catch(() => undefined)
      .finally(() => (settled = true));
  });
  const password = await waitFor(() => {
    const input = document.getElementById("reauth-pw");
    expect(input).not.toBeNull();
    return input as HTMLInputElement;
  });
  fireEvent.change(password, { target: { value: "pw" } });
  fireEvent.submit(password.closest("form")!);
  await waitFor(() => expect(settled).toBe(true));

  expect(signIn).toStrictEqual({
    username: "acme-owner",
    password: "pw",
    ...(business && { tenantId: business }),
  });
  expect(answer).toEqual(saved);
  expect(saves).toHaveLength(saved ? 2 : 1);
});
