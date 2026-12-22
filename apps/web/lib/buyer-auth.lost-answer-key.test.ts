/**
 * W-2762: a forced sign-in is not a logout. The submit key survives a failed token refresh and the
 * expired-session sign-in; only the buyer's own Sign out drops it.
 */
jest.mock("axios", () => {
  const real = jest.requireActual("axios").default;
  return { __esModule: true, default: { create: real.create, post: jest.fn(), get: jest.fn() } };
});

import axios from "axios";
import { buyerApiClient } from "./buyer-api-client";
import { buyerLogout } from "./buyer-auth";
import { buyerSubmitKeyFor } from "./api/buyer-submit-key";

const post = axios.post as jest.Mock;
const SCOPE = "b1|t-1";

beforeEach(() => {
  localStorage.clear();
  post.mockReset();
  localStorage.setItem("rf:buyer:accessToken", "a");
  localStorage.setItem("rf:buyer:refreshToken", "r");
});

it("a failed token refresh clears the session and keeps the key", async () => {
  const before = buyerSubmitKeyFor({}, SCOPE);
  post.mockRejectedValue(new Error("refresh refused"));
  await expect(
    buyerApiClient.post(
      "/buyer/orders",
      {},
      {
        adapter: async (config) =>
          Promise.reject(Object.assign(new Error("401"), { config, response: { status: 401 } })),
      },
    ),
  ).rejects.toThrow("refresh refused");
  expect(localStorage.getItem("rf:buyer:accessToken")).toBeNull();
  expect(buyerSubmitKeyFor({}, SCOPE)).toBe(before);
});

it("signing in again because the session expired keeps the key", async () => {
  const before = buyerSubmitKeyFor({}, SCOPE);
  post.mockResolvedValue({});
  await buyerLogout("session-expired");
  expect(buyerSubmitKeyFor({}, SCOPE)).toBe(before);
});

it("the buyer's own sign out drops every seller's key", async () => {
  const a = buyerSubmitKeyFor({}, SCOPE);
  const b = buyerSubmitKeyFor({}, "b1|t-2");
  post.mockResolvedValue({});
  await buyerLogout();
  expect(buyerSubmitKeyFor({}, SCOPE)).not.toBe(a);
  expect(buyerSubmitKeyFor({}, "b1|t-2")).not.toBe(b);
});

it("storage that cannot be read still returns one steady key", () => {
  const read = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("SecurityError");
  });
  const write = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("SecurityError");
  });
  const first = buyerSubmitKeyFor({}, "b9|t-9");
  expect(buyerSubmitKeyFor({}, "b9|t-9")).toBe(first);
  read.mockRestore();
  write.mockRestore();
});
