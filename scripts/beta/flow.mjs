// Per-row error collection. `reset()` runs right after sign-in, so a 4xx during the login page never counts against a row.
export function createCollector() {
  const c = {
    consoleErrors: [],
    failedRequests: [],
    reset() {
      c.consoleErrors.length = 0;
      c.failedRequests.length = 0;
    },
    snapshot: () => ({
      consoleErrors: [...c.consoleErrors],
      failedRequests: [...c.failedRequests],
    }),
  };
  return c;
}
