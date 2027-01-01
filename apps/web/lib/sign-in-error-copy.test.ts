import { signInUnanswered } from "./sign-in-error-copy";

/** W-3695: no answer is never "wrong password"; an answer is never "couldn't reach the server". */
const answer = (status: number, data?: unknown) => ({ response: { status, data } });

it.each([
  ["nothing came back", Object.assign(new Error("Network Error"), { request: {} })],
  ["a 200 without a token", new Error("Network Error")],
  ["408", answer(408)],
  ["a bare 502", answer(502, "<html>Bad gateway</html>")],
  ["a proxy's own 502, which carries a number as its code", answer(502, { code: 502 })],
  ["the API's own 500", answer(500, { statusCode: 500, message: "Internal server error" })],
])("%s is no answer", (_n, err) => {
  expect(signInUnanswered(err)).toBe(true);
});

it.each([
  ["400", answer(400)],
  ["401", answer(401, { message: "Invalid credentials" })],
  ["403", answer(403, { message: "Verify your email first." })],
  ["429", answer(429, { message: "Too many requests." })],
  ["a coded 503", answer(503, { code: "SIGN_IN_PAUSED", message: "Back at 9." })],
])("%s is an answer", (_n, err) => {
  expect(signInUnanswered(err)).toBe(false);
});
