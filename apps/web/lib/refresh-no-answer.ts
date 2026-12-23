import { noResponse } from "./credit-note-error-copy";

/** W-2741: a 200 without a token (a proxy's page) didn't come from the API, so it counts as no answer too. */
export function requireToken(data: { accessToken?: string } | null): void {
  if (!data?.accessToken) throw new Error("Network Error"); // the message `noResponse` knows
}

/** W-2684: the server did not judge the session (no answer, 408, 429, 5xx), so none of it is dropped. */
export function serverDidNotJudge(err: unknown): boolean {
  const status = (err as { response?: { status?: number } } | null)?.response?.status;
  if (status === undefined) return noResponse(err);
  return status === 408 || status === 429 || status >= 500;
}
