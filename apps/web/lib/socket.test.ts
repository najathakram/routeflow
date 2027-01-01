/**
 * `connectSocket` hands socket.io either a fixed token (staff callers, unchanged) or a getter
 * that socket.io asks on every (re)connect attempt (the buyer portal, #2095 / B104), so a socket
 * that drops after its first token expired reconnects on the current one.
 *
 * #2167: the server ends a socket whose token expired with a server-side disconnect
 * ("io server disconnect"), after which socket.io never reconnects on its own, so live tracking
 * used to stop silently. With `recovery`, an expiry kick (or a connect_error on an expired
 * token) refreshes the token once and reconnects; a failed refresh ends in `onSessionExpired`,
 * never a loop. Fixtures are placeholders.
 */
const mockIo = jest.fn();
jest.mock("socket.io-client", () => ({
  io: (...args: unknown[]) => mockIo(...args),
}));

import { connectSocket, disconnectSocket, isJwtExpired } from "./socket";

type Handler = (...args: unknown[]) => void;

interface FakeSock {
  connected: boolean;
  active: boolean;
  connect: jest.Mock;
  disconnect: jest.Mock;
  removeAllListeners: jest.Mock;
  on: jest.Mock;
  off: jest.Mock;
  emit(event: string, ...args: unknown[]): void;
}
function fakeSocket(): FakeSock {
  const handlers = new Map<string, Handler[]>();
  const s: FakeSock = {
    connected: false,
    active: false,
    disconnect: jest.fn(() => {
      s.connected = false;
      s.active = false;
    }),
    connect: jest.fn(),
    removeAllListeners: jest.fn(() => handlers.clear()),
    off: jest.fn(),
    on: jest.fn((event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return s;
    }),
    emit(event: string, ...args: unknown[]) {
      for (const h of handlers.get(event) ?? []) h(...args);
    },
  };
  return s;
}
type FakeSocket = ReturnType<typeof fakeSocket>;

/** An unsigned JWT-shaped token with the given `exp` (seconds). Only the payload is read. */
function jwtWithExp(expSec: number, sub = "buyer-1"): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, exp: expSec })}.sig`;
}
const nowSec = () => Math.floor(Date.now() / 1000);
/** Lets the refresh promise chain settle. */
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

let current: FakeSocket;
beforeEach(() => {
  mockIo.mockReset();
  mockIo.mockImplementation(() => (current = fakeSocket()));
  disconnectSocket();
});

it("a fixed token is sent as-is", () => {
  connectSocket("tok-staff");
  expect(mockIo.mock.calls[0][1].auth).toEqual({ token: "tok-staff" });
});

it("a getter is asked on every connect attempt, so each one carries the current token", () => {
  let token: string | null = "tok-1";
  connectSocket(() => token);
  const auth = mockIo.mock.calls[0][1].auth as (cb: (data: { token: string }) => void) => void;
  expect(typeof auth).toBe("function");

  const sent: Array<{ token: string }> = [];
  auth((data) => sent.push(data));
  token = "tok-2";
  auth((data) => sent.push(data));
  token = null;
  auth((data) => sent.push(data));

  expect(sent).toEqual([{ token: "tok-1" }, { token: "tok-2" }, { token: "" }]);
});

it("without recovery no listener is added (staff callers unchanged)", () => {
  connectSocket("tok-staff");
  expect(current.on).not.toHaveBeenCalled();
});

describe("isJwtExpired", () => {
  it("reads exp from the payload, with a skew margin", () => {
    expect(isJwtExpired(jwtWithExp(nowSec() - 1))).toBe(true);
    expect(isJwtExpired(jwtWithExp(nowSec() + 10))).toBe(true); // inside the 30 s skew
    expect(isJwtExpired(jwtWithExp(nowSec() + 3600))).toBe(false);
  });
  it("a missing or unreadable token counts as expired; one without exp does not", () => {
    expect(isJwtExpired(null)).toBe(true);
    expect(isJwtExpired("not-a-jwt")).toBe(true);
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    expect(isJwtExpired(`${b64({})}.${b64({ sub: "x" })}.sig`)).toBe(false);
  });
});

describe("#2167 expiry recovery", () => {
  function setup(refreshResult: boolean | (() => Promise<boolean>), initialToken: string) {
    let token: string | null = initialToken;
    const refresh = jest.fn(async () => {
      const ok = typeof refreshResult === "function" ? await refreshResult() : refreshResult;
      if (ok) token = jwtWithExp(nowSec() + 3600);
      return ok;
    });
    const onSessionExpired = jest.fn();
    const socket = connectSocket(() => token, {
      refresh,
      onSessionExpired,
    }) as unknown as FakeSocket;
    return { socket, refresh, onSessionExpired, getToken: () => token };
  }

  it("expiry kick → refresh → reconnect on the new token", async () => {
    const { socket, refresh, onSessionExpired, getToken } = setup(true, jwtWithExp(nowSec() - 5));
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(isJwtExpired(getToken())).toBe(false);
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it("expiry kick, refresh fails → session expired, no reconnect", async () => {
    const { socket, refresh, onSessionExpired } = setup(false, jwtWithExp(nowSec() - 5));
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(socket.connect).not.toHaveBeenCalled();
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it("a thrown refresh counts as a failed one", async () => {
    const { socket, onSessionExpired } = setup(
      () => Promise.reject(new Error("network")),
      jwtWithExp(nowSec() - 5),
    );
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(socket.connect).not.toHaveBeenCalled();
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it("a server kick while the token is still valid is not treated as expiry", async () => {
    const { socket, refresh, onSessionExpired } = setup(true, jwtWithExp(nowSec() + 3600));
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(refresh).not.toHaveBeenCalled();
    expect(socket.connect).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it("W-3695: kicked on the old token after another tab renewed: connects on the new one, once", async () => {
    let token = jwtWithExp(nowSec() - 5);
    const recovery = { refresh: jest.fn(async () => true), onSessionExpired: jest.fn() };
    const socket = connectSocket(() => token, recovery) as unknown as FakeSocket;
    const { auth } = mockIo.mock.calls.at(-1)![1];
    const signIn = () => auth(() => undefined); // what socket.io calls on every connect
    signIn();
    token = jwtWithExp(nowSec() + 3600);
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(recovery.refresh).not.toHaveBeenCalled();
    signIn();
    socket.emit("disconnect", "io server disconnect"); // kicked on the new token too: not an expiry
    await flush();
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });

  it("W-3695: kicked after someone else signed in in another tab: never connects as them", async () => {
    let token = jwtWithExp(nowSec() + 3600);
    const recovery = { refresh: jest.fn(async () => true), onSessionExpired: jest.fn() };
    const socket = connectSocket(() => token, recovery) as unknown as FakeSocket;
    mockIo.mock.calls.at(-1)![1].auth(() => undefined);
    token = jwtWithExp(nowSec() + 3600, "buyer-2");
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(socket.connect).not.toHaveBeenCalled();
    expect(recovery.refresh).not.toHaveBeenCalled();
    expect(recovery.onSessionExpired).not.toHaveBeenCalled();
  });

  it.each([
    ["while the renewal had no answer yet", -5, 3600, "buyer-2", 0],
    ["and their token has run out too", -5, -5, "buyer-2", 0],
    ["nobody else: the same person in the other tab", -5, 3600, "buyer-1", 1],
  ])(
    "W-3695: someone else signed in in another tab, %s: live updates reconnect only for the same sign-in",
    async (_n, mine, theirs, who, connects) => {
      let token = jwtWithExp(nowSec() + mine);
      let answer = (_ok: boolean) => undefined as void;
      const refresh = jest.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
      const onSessionExpired = jest.fn();
      const socket = connectSocket(() => token, { refresh, onSessionExpired });
      mockIo.mock.calls.at(-1)![1].auth(() => undefined);
      if (theirs < 0) token = jwtWithExp(nowSec() + theirs, who); // there before the kick
      (socket as unknown as FakeSocket).emit("disconnect", "io server disconnect");
      await flush();
      token = jwtWithExp(nowSec() + 3600, who); // signed in, or renewed by this tab
      answer(true);
      await flush();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(socket.connect).toHaveBeenCalledTimes(connects);
      expect(onSessionExpired).not.toHaveBeenCalled();
    },
  );

  it("a network drop is left to socket.io's own reconnection", async () => {
    const { socket, refresh } = setup(true, jwtWithExp(nowSec() - 5));
    socket.emit("disconnect", "transport close");
    await flush();
    expect(refresh).not.toHaveBeenCalled();
    expect(socket.connect).not.toHaveBeenCalled();
  });

  it("connect_error on an expired token refreshes and connects on the new token", async () => {
    const { socket, refresh, onSessionExpired } = setup(true, jwtWithExp(nowSec() - 5));
    socket.emit("connect_error", new Error("xhr poll error"));
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    // W-3695: a refused socket is not retried by socket.io; while it does retry, connect() does nothing.
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(onSessionExpired).not.toHaveBeenCalled();
  });

  it("connect_error on an expired token with a failed refresh stops retrying", async () => {
    const { socket, onSessionExpired } = setup(false, jwtWithExp(nowSec() - 5));
    socket.emit("connect_error", new Error("xhr poll error"));
    await flush();
    expect(socket.disconnect).toHaveBeenCalled();
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it("a second expiry signal while a refresh is in flight shares that refresh", async () => {
    let resolve!: (ok: boolean) => void;
    const pending = new Promise<boolean>((r) => (resolve = r));
    const { socket, refresh } = setup(() => pending, jwtWithExp(nowSec() - 5));
    socket.emit("connect_error", new Error("a"));
    socket.emit("disconnect", "io server disconnect");
    resolve(true);
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("repeated expiry kicks with no stable connection stop after 3 recoveries", async () => {
    // The refresh "succeeds" but the server keeps kicking (e.g. the new token is expired too).
    let token: string | null = jwtWithExp(nowSec() - 5);
    const refresh = jest.fn(async () => true);
    const onSessionExpired = jest.fn();
    const socket = connectSocket(() => token, {
      refresh,
      onSessionExpired,
    }) as unknown as FakeSocket;
    for (let i = 0; i < 5; i++) {
      socket.emit("disconnect", "io server disconnect");
      await flush();
    }
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(socket.connect).toHaveBeenCalledTimes(3);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    token = null;
  });

  it("a connection that stays up resets the recovery budget", async () => {
    jest.useFakeTimers();
    try {
      let token: string | null = null;
      const refresh = jest.fn(async () => true);
      const onSessionExpired = jest.fn();
      const socket = connectSocket(() => token, {
        refresh,
        onSessionExpired,
      }) as unknown as FakeSocket;
      // Four separate expiries, each after a connection that stayed up: one more than the cap,
      // so only the reset lets the fourth recover instead of ending the session.
      for (let round = 0; round < 4; round++) {
        token = jwtWithExp(nowSec() - 5);
        socket.emit("disconnect", "io server disconnect");
        await flush();
        socket.emit("connect");
        jest.advanceTimersByTime(30_000);
      }
      expect(refresh).toHaveBeenCalledTimes(4);
      expect(onSessionExpired).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  describe("W-3695: the server doesn't answer the refresh", () => {
    const noAnswer = () =>
      Promise.reject(Object.assign(new Error("Network Error"), { request: {} }));
    const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms);
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it("asks again until it does, more often than the cap, then connects", async () => {
      let up = false;
      const { socket, refresh, onSessionExpired } = setup(
        () => (up ? Promise.resolve(true) : noAnswer()),
        jwtWithExp(nowSec() - 5),
      );
      socket.emit("disconnect", "io server disconnect");
      await wait(2_000 + 4_000 + 8_000 + 15_000);
      expect(refresh).toHaveBeenCalledTimes(5);
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(socket.connect).not.toHaveBeenCalled();
      up = true;
      await wait(15_000);
      expect(socket.connect).toHaveBeenCalledTimes(1);
      expect(onSessionExpired).not.toHaveBeenCalled();
    });

    it("the unanswered tries are one recovery: two more are still allowed", async () => {
      const token = jwtWithExp(nowSec() - 5);
      const refresh = jest.fn(async () => true);
      for (let i = 0; i < 4; i++) refresh.mockImplementationOnce(noAnswer);
      const onSessionExpired = jest.fn();
      const socket = connectSocket(() => token, {
        refresh,
        onSessionExpired,
      }) as unknown as FakeSocket;
      for (let kick = 1; kick <= 3; kick++) {
        socket.emit("disconnect", "io server disconnect");
        await wait(60_000);
        expect(socket.connect).toHaveBeenCalledTimes(kick);
      }
      expect(onSessionExpired).not.toHaveBeenCalled();
      socket.emit("disconnect", "io server disconnect");
      await wait(0);
      expect(onSessionExpired).toHaveBeenCalledTimes(1);
    });

    it("a refusal after the wait ends the session", async () => {
      const answers = [noAnswer, () => Promise.resolve(false)];
      const { socket, onSessionExpired } = setup(
        () => answers.shift()!(),
        jwtWithExp(nowSec() - 5),
      );
      socket.emit("connect_error", new Error("xhr poll error"));
      await wait(1_999);
      expect(onSessionExpired).not.toHaveBeenCalled();
      await wait(1);
      expect(onSessionExpired).toHaveBeenCalledTimes(1);
      expect(socket.connect).not.toHaveBeenCalled();
    });

    it("closing the socket ends the asking", async () => {
      const { socket, refresh, onSessionExpired } = setup(noAnswer, jwtWithExp(nowSec() - 5));
      socket.emit("disconnect", "io server disconnect");
      await wait(0);
      disconnectSocket();
      await wait(120_000);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(socket.connect).not.toHaveBeenCalled();
      expect(onSessionExpired).not.toHaveBeenCalled();
    });

    it("a new socket in its place ends the old one's asking", async () => {
      const { socket, refresh } = setup(noAnswer, jwtWithExp(nowSec() - 5));
      socket.emit("disconnect", "io server disconnect");
      await wait(0);
      connectSocket("tok-staff");
      await wait(120_000);
      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * W-3695: every mix of what ended the connection, the token stored then, and the renewal's answers (a late one is "no
   * answer" first). A code is `connects by hand, renewals asked, session over`, two minutes later.
   * On master a refusal to connect left the connecting to socket.io, one unanswered try ended the session, and a
   * token renewed in another tab was not looked at after a kick.
   */
  describe("W-3695: the table of mixes", () => {
    const KICK = ["disconnect", "io server disconnect"];
    const REFUSED = ["connect_error", new Error("unauthorized")];
    const DROP = ["disconnect", "transport close"];
    const ANSWERS = ["yes", "no", "late yes", "late no", "never"];
    const ROWS: [name: string, stored: string, signal: unknown[], codes: string][] = [
      ["kicked", "expired", KICK, "1,1,- 0,1,over 1,2,- 0,2,over 0,11,-"],
      ["refused", "expired", REFUSED, "1,1,- 0,1,over 1,2,- 0,2,over 0,11,-"],
      ["dropped", "expired", DROP, "0,0,- 0,0,- 0,0,- 0,0,- 0,0,-"],
      // A role change or a switched-off account: the token's time isn't over, so the page's next call finds out.
      ["kicked", "still valid", KICK, "0,0,- 0,0,- 0,0,- 0,0,- 0,0,-"],
      ["refused", "still valid", REFUSED, "0,0,- 0,0,- 0,0,- 0,0,- 0,0,-"],
      ["dropped", "still valid", DROP, "0,0,- 0,0,- 0,0,- 0,0,- 0,0,-"],
      ["kicked", "renewed elsewhere", KICK, "1,0,- 1,0,- 1,0,- 1,0,- 1,0,-"],
      ["refused", "renewed elsewhere", REFUSED, "1,0,- 1,0,- 1,0,- 1,0,- 1,0,-"],
      ["dropped", "renewed elsewhere", DROP, "0,0,- 0,0,- 0,0,- 0,0,- 0,0,-"],
      ["kicked", "signed out", KICK, "1,1,- 0,1,over 1,2,- 0,2,over 0,11,-"],
    ];
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it.each(ROWS)("%s, token: %s", async (_name, stored, signal, codes) => {
      const seen: string[] = [];
      for (const answer of ANSWERS) {
        disconnectSocket();
        const valid = jwtWithExp(nowSec() + 3600);
        let token: string | null = stored === "still valid" ? valid : jwtWithExp(nowSec() - 5);
        let asked = 0;
        const refresh = async () => {
          asked += 1;
          if (answer === "never" || (answer.startsWith("late") && asked === 1))
            throw Object.assign(new Error("Network Error"), { request: {} });
          if (answer.endsWith("yes")) token = valid;
          return answer.endsWith("yes");
        };
        const onSessionExpired = jest.fn();
        const socket = connectSocket(() => token, { refresh, onSessionExpired });
        mockIo.mock.calls.at(-1)![1].auth(() => undefined);
        if (stored === "renewed elsewhere") token = valid;
        if (stored === "signed out") token = null;
        (socket as unknown as FakeSocket).emit(...(signal as [string, unknown]));
        await jest.advanceTimersByTimeAsync(120_000);
        const over = onSessionExpired.mock.calls.length ? "over" : "-";
        seen.push([(socket.connect as jest.Mock).mock.calls.length, asked, over].join());
      }
      expect(seen.join(" ")).toBe(codes);
    });
  });

  it("W-3695: only a socket with recovery goes on retrying through a long outage", () => {
    setup(true, jwtWithExp(nowSec() + 3600));
    expect(mockIo.mock.calls[0][1].reconnectionAttempts).toBe(Infinity);
    disconnectSocket();
    connectSocket("tok-staff");
    expect(mockIo.mock.calls[1][1].reconnectionAttempts).toBe(5);
  });

  it("a refresh that lands after disconnectSocket() never reconnects the discarded socket", async () => {
    let resolve!: (ok: boolean) => void;
    const pending = new Promise<boolean>((r) => (resolve = r));
    const { socket, onSessionExpired } = setup(() => pending, jwtWithExp(nowSec() - 5));
    socket.emit("disconnect", "io server disconnect");
    disconnectSocket();
    resolve(true);
    await flush();
    expect(socket.connect).not.toHaveBeenCalled();
    expect(onSessionExpired).not.toHaveBeenCalled();
  });
});
