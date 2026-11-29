/** @jest-environment node */
import fs from "fs";
import os from "os";
import path from "path";
import {
  OPERATOR_ACCESS_KEY,
  OPERATOR_REFRESH_KEY,
  refreshOperatorState,
  startOperatorStateRefresher,
} from "./e2e-operator-state";

const LOCAL = {
  PLAYWRIGHT_BASE_URL: "http://localhost:3001",
  PLAYWRIGHT_TENANT_SLUG: "e2e-routeflow",
};

function tmpState(entries: Array<{ name: string; value: string }>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "op-state-"));
  const file = path.join(dir, "operator.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      cookies: [{ name: "rf-op-auth", value: "1" }],
      origins: [{ origin: "http://localhost:3001", localStorage: entries }],
    }),
  );
  return file;
}

const OLD = [
  { name: OPERATOR_ACCESS_KEY, value: "old-access" },
  { name: OPERATOR_REFRESH_KEY, value: "old-refresh" },
  { name: "rf-last-workspace", value: "e2e-routeflow" },
];

const okLogin =
  (calls: Array<{ url: string; init: any }> = []) =>
  async (url: string, init: any) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ accessToken: "new-access", refreshToken: "new-refresh", user: {} }),
    };
  };

describe("REG-B1528 operator storage state re-mint", () => {
  it("writes a fresh token pair into the file and leaves everything else alone", async () => {
    const file = tmpState(OLD);
    const calls: Array<{ url: string; init: any }> = [];
    const r = await refreshOperatorState({
      file,
      apiOrigin: "http://localhost:3000",
      tenantSlug: "e2e-routeflow",
      username: "admin",
      password: "pw",
      fetchImpl: okLogin(calls),
    });
    expect(r).toBe("refreshed");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    const ls = saved.origins[0].localStorage;
    expect(ls.find((e: any) => e.name === OPERATOR_ACCESS_KEY).value).toBe("new-access");
    expect(ls.find((e: any) => e.name === OPERATOR_REFRESH_KEY).value).toBe("new-refresh");
    expect(ls.find((e: any) => e.name === "rf-last-workspace").value).toBe("e2e-routeflow");
    expect(saved.cookies).toEqual([{ name: "rf-op-auth", value: "1" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://localhost:3000/api/v1/auth/login");
    expect(calls[0].init.headers["x-tenant-slug"]).toBe("e2e-routeflow");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["operator.json"]); // no temp file left
  });

  it("does nothing, and does not log in, before setup has written the file", async () => {
    const calls: Array<{ url: string; init: any }> = [];
    const r = await refreshOperatorState({
      file: path.join(os.tmpdir(), "does-not-exist-op-state.json"),
      apiOrigin: "http://localhost:3000",
      tenantSlug: "e2e-routeflow",
      username: "admin",
      password: "pw",
      fetchImpl: okLogin(calls),
    });
    expect(r).toBe("no-file");
    expect(calls).toHaveLength(0);
  });

  it("throws and keeps the old tokens when the login is refused", async () => {
    const file = tmpState(OLD);
    await expect(
      refreshOperatorState({
        file,
        apiOrigin: "http://localhost:3000",
        tenantSlug: "e2e-routeflow",
        username: "admin",
        password: "pw",
        fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }),
      }),
    ).rejects.toThrow(/HTTP 429/);
    const ls = JSON.parse(fs.readFileSync(file, "utf8")).origins[0].localStorage;
    expect(ls.find((e: any) => e.name === OPERATOR_ACCESS_KEY).value).toBe("old-access");
  });

  it("throws when the file has no operator tokens to update", async () => {
    const file = tmpState([{ name: "rf-last-workspace", value: "x" }]);
    await expect(
      refreshOperatorState({
        file,
        apiOrigin: "http://localhost:3000",
        tenantSlug: "e2e-routeflow",
        username: "admin",
        password: "pw",
        fetchImpl: okLogin(),
      }),
    ).rejects.toThrow(/no rf:op:accessToken/);
  });

  describe("startOperatorStateRefresher", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it("re-mints on every interval, well inside the 15 minute token TTL, until stopped", async () => {
      const file = tmpState(OLD);
      const calls: Array<{ url: string; init: any }> = [];
      const stop = startOperatorStateRefresher({
        file,
        apiOrigin: "http://localhost:3000",
        username: "admin",
        password: "pw",
        env: LOCAL,
        intervalMs: 1000,
        fetchImpl: okLogin(calls),
        log: () => undefined,
      });
      await jest.advanceTimersByTimeAsync(2500);
      expect(calls).toHaveLength(2);
      stop();
      await jest.advanceTimersByTimeAsync(5000);
      expect(calls).toHaveLength(2);
    });

    it("never logs in for a non-local target outside GitHub Actions", async () => {
      const calls: Array<{ url: string; init: any }> = [];
      const lines: string[] = [];
      const stop = startOperatorStateRefresher({
        file: tmpState(OLD),
        apiOrigin: "https://example.invalid",
        username: "admin",
        password: "pw",
        env: { PLAYWRIGHT_BASE_URL: "https://routeflowweb-production.up.railway.app" },
        intervalMs: 1000,
        fetchImpl: okLogin(calls),
        log: (l) => lines.push(l),
      });
      await jest.advanceTimersByTimeAsync(5000);
      expect(calls).toHaveLength(0);
      expect(lines.join("\n")).toMatch(/guard refused/);
      stop();
    });

    it("never logs in for a tenant that is not an approved test tenant", async () => {
      const calls: Array<{ url: string; init: any }> = [];
      startOperatorStateRefresher({
        file: tmpState(OLD),
        apiOrigin: "http://localhost:3000",
        username: "admin",
        password: "pw",
        env: { ...LOCAL, PLAYWRIGHT_TENANT_SLUG: "acme-live" },
        intervalMs: 1000,
        fetchImpl: okLogin(calls),
        log: () => undefined,
      });
      await jest.advanceTimersByTimeAsync(5000);
      expect(calls).toHaveLength(0);
    });
  });
});
