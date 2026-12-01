import { e2eRunOptions, QUARANTINE_TAG } from "./e2e-run-options";

// LT-5 rows 17-18: the knobs playwright.config.ts reads. Defaults stay exactly today's (CI 1 worker, 2 retries,
// trace retained on failure); a sharded run can ask for 2 workers and 1 retry with trace on the first retry. The gate
// run skips @quarantine titles; the nightly run sets E2E_INCLUDE_QUARANTINE=1.
describe("e2eRunOptions", () => {
  it("keeps today's defaults on CI and locally", () => {
    expect(e2eRunOptions({ CI: "true" })).toEqual({
      workers: 1,
      retries: 2,
      trace: "retain-on-failure",
      grepInvert: /@quarantine/,
    });
    expect(e2eRunOptions({}).workers).toBe(2);
  });

  it("skips @quarantine titles unless the nightly run asks for them", () => {
    expect(QUARANTINE_TAG).toBe("@quarantine");
    expect(e2eRunOptions({ CI: "true" }).grepInvert?.test("order total @quarantine")).toBe(true);
    expect(e2eRunOptions({ CI: "true" }).grepInvert?.test("order total")).toBe(false);
    expect(e2eRunOptions({ CI: "true", E2E_INCLUDE_QUARANTINE: "1" }).grepInvert).toBeUndefined();
  });

  it("a sharded run sets workers, retries and trace on the first retry", () => {
    expect(
      e2eRunOptions({
        CI: "true",
        E2E_WORKERS: "2",
        E2E_RETRIES: "1",
        E2E_TRACE: "on-first-retry",
      }),
    ).toEqual({ workers: 2, retries: 1, trace: "on-first-retry", grepInvert: /@quarantine/ });
  });

  it("a bad value falls back to the default, never 0 workers or a negative retry", () => {
    const o = e2eRunOptions({
      CI: "true",
      E2E_WORKERS: "0",
      E2E_RETRIES: "-1",
      E2E_TRACE: "always",
    });
    expect(o.workers).toBe(1);
    expect(o.retries).toBe(2);
    expect(o.trace).toBe("retain-on-failure");
    expect(e2eRunOptions({ CI: "true", E2E_WORKERS: "abc" }).workers).toBe(1);
    expect(e2eRunOptions({ CI: "true", E2E_WORKERS: "9" }).workers).toBe(1);
  });
});
