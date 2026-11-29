/**
 * B355 / SA-1419 S1 (dual mode): both web API clients send credentials (the httpOnly refresh cookie) on every
 * call and on their refresh posts. Body tokens and localStorage stay until S2, so this pins only the transport.
 * Red on master: `axios.create` is called with no `withCredentials` and the refresh `axios.post` carries no
 * third argument.
 */
import { OP_KEYS, BUYER_KEYS } from "./auth-keys";

type ErrorHandler = (error: unknown) => Promise<unknown>;

let createMock: jest.Mock;
let postMock: jest.Mock;
let instance: jest.Mock & {
  interceptors: { request: { use: jest.Mock }; response: { use: jest.Mock } };
};

function load(module: "./api-client" | "./buyer-api-client"): ErrorHandler {
  jest.resetModules();
  jest.doMock("axios", () => {
    instance = Object.assign(
      jest.fn(() => Promise.resolve({ data: {} })),
      { interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } } },
    );
    createMock = jest.fn(() => instance);
    postMock = jest.fn();
    return { __esModule: true, default: { create: createMock, post: postMock } };
  });
  require(module);
  return instance.interceptors.response.use.mock.calls[0][1];
}

describe("REG-B355 S1: web clients send the refresh cookie (withCredentials dual mode)", () => {
  beforeEach(() => localStorage.clear());

  it("the staff client is created with withCredentials: true", () => {
    load("./api-client");
    expect(createMock.mock.calls[0][0].withCredentials).toBe(true);
  });

  it("the buyer client is created with withCredentials: true", () => {
    load("./buyer-api-client");
    expect(createMock.mock.calls[0][0].withCredentials).toBe(true);
  });

  it("the staff refresh post carries withCredentials and still sends the body token", async () => {
    const onError = load("./api-client");
    localStorage.setItem(OP_KEYS.refreshToken, "r-1");
    postMock.mockResolvedValue({ data: { accessToken: "a-2", refreshToken: "r-2" } });
    await onError({ response: { status: 401 }, config: { url: "/orders", headers: {} } });
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock.mock.calls[0][1]).toEqual({ refreshToken: "r-1" });
    expect(postMock.mock.calls[0][2]).toEqual({ withCredentials: true });
  });

  it("the buyer refresh post carries withCredentials and still sends the body token", async () => {
    const onError = load("./buyer-api-client");
    localStorage.setItem(BUYER_KEYS.refreshToken, "br-1");
    postMock.mockResolvedValue({ data: { accessToken: "ba-2", refreshToken: "br-2" } });
    await onError({ response: { status: 401 }, config: { url: "/buyer/orders", headers: {} } });
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock.mock.calls[0][1]).toEqual({ refreshToken: "br-1" });
    expect(postMock.mock.calls[0][2]).toEqual({ withCredentials: true });
  });
});
