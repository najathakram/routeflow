export const SIGN_IN_NO_ANSWER_COPY =
  "We couldn't reach the server. Check your connection and try again.";

/**
 * W-3695: a sign-in that got no answer (nothing came back, 408, or a 5xx the API didn't write) says nothing about the
 * password. The API's own codes are text; a proxy's 502 page carries a number.
 */
export function signInUnanswered(err: unknown): boolean {
  const res = (err as { response?: { status: number; data?: { code?: unknown } } } | null)
    ?.response;
  return !res || res.status === 408 || (res.status >= 500 && typeof res.data?.code !== "string");
}
