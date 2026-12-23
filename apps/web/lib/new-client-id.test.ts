import { newClientId } from "./new-client-id";

describe("newClientId", () => {
  afterEach(() => jest.restoreAllMocks());

  it("gives distinct ids for many calls in one tick", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newClientId()));
    expect(ids.size).toBe(1000);
  });

  it("stays distinct with crypto.randomUUID absent and Date.now and Math.random frozen", () => {
    const original = globalThis.crypto;
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
    try {
      jest.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
      jest.spyOn(Math, "random").mockReturnValue(0.5);
      const ids = new Set(Array.from({ length: 1000 }, () => newClientId()));
      expect(ids.size).toBe(1000);
    } finally {
      Object.defineProperty(globalThis, "crypto", { value: original, configurable: true });
    }
  });
});
