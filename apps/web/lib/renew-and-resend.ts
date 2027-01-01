import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from "axios";
import { serverDidNotJudge } from "./refresh-no-answer";
import { forgetSession, renewOnce, sameUser, sentToken, type TokenPair } from "./renew-once";

interface Surface {
  keys: TokenPair;
  /** Where this session is renewed. */
  url: string;
  /** Someone else signed in here meanwhile: start the page over as them. */
  startOver: () => void;
  /** The session is over and its tokens are gone. */
  signedOut: () => void;
}

/** Calls refused while a renewal is open. Each goes out again with the new token, never as another person. */
export function waitingCalls(client: AxiosInstance) {
  let queue: Array<{ resolve: (token: string) => void; reject: (err: unknown) => void }> = [];
  return {
    any: () => queue.length > 0,
    add: (error: { config: InternalAxiosRequestConfig }) =>
      new Promise((resolve, reject) => {
        const { config } = error;
        const sent = sentToken(config);
        const resend = (token: string) => {
          if (!sameUser(sent, token)) return reject(error);
          config.headers.Authorization = `Bearer ${token}`;
          resolve(client(config));
        };
        queue.push({ resolve: resend, reject });
      }),
    settle: (error: unknown, token: string | null = null) => {
      queue.forEach((p) => (error ? p.reject(error) : p.resolve(token!)));
      queue = [];
    },
  };
}

/** Platform admin and buyer: a call refused with 401 renews the session once and is sent again; calls refused meanwhile wait. */
export function renewAndResend(
  client: AxiosInstance,
  { keys, url, startOver, signedOut }: Surface,
) {
  let isRefreshing = false;
  const waiting = waitingCalls(client);

  client.interceptors.response.use(
    (response) => response,
    async (error) => {
      const original = error.config as typeof error.config & { _retry?: boolean };
      // Once per call, and never for the sign-in endpoints.
      if (
        error.response?.status !== 401 ||
        original._retry ||
        /\/auth\/(refresh|login|logout)/.test(original.url ?? "")
      )
        return Promise.reject(error);

      if (isRefreshing) return waiting.add(error);
      const sent = sentToken(original);

      original._retry = true;
      isRefreshing = true;

      try {
        const { token } = await renewOnce<TokenPair>(
          keys,
          (refreshToken) => axios.post(url, { refreshToken }),
          sent,
        );
        // Someone else signed in here meanwhile: this call is never sent as them.
        if (!sameUser(sent, token)) {
          waiting.settle(error, null);
          startOver();
          return Promise.reject(error);
        }

        original.headers.Authorization = `Bearer ${token}`;
        waiting.settle(null, token);
        return client(original);
      } catch (refreshError) {
        waiting.settle(refreshError, null);
        if (serverDidNotJudge(refreshError)) return Promise.reject(refreshError);
        forgetSession(keys, true);
        signedOut();
        return Promise.reject(refreshError);
      } finally {
        isRefreshing = false;
      }
    },
  );
}
