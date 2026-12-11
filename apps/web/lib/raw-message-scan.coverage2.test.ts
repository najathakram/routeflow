import { onErrorHandlerCount, rawMessageReadsInOnError } from "./raw-message-scan";

/**
 * W-1947 (scan coverage round 2): handler shapes the onError scan must follow so a pin at ZERO cannot be bypassed by moving
 * the read out of the inline `onError: (err) => ...` property. Each case feeds a source string to the scan and asserts the
 * handler count and the raw reads. Written red on master before the implementation lands.
 *
 * Callee is `m.mutate` / `m.mutateAsync`. The error param is named `err` (a known receiver) so a case fails on resolution
 * of the SHAPE, never on the receiver-name list.
 */
const reads = (src: string, callee = "m.mutate") => rawMessageReadsInOnError(src, callee, "tsx");
const count = (src: string, callee = "m.mutate") => onErrorHandlerCount(src, callee, "tsx");

describe("onError scan coverage, round 2 (W-1947)", () => {
  describe("1. shorthand `{ onError }`", () => {
    const raw = `
      function F() {
        const onError = (err: unknown) => toast(err.message);
        m.mutate(body, { onError });
      }`;
    const safe = `
      function F() {
        const onError = () => toast("Could not save.");
        m.mutate(body, { onSuccess, onError });
      }`;
    it("resolves the shorthand to its declaration and reads the raw message", () => {
      expect(count(raw)).toBe(1);
      expect(reads(raw)).toEqual(["err.message"]);
    });
    it("counts a safe shorthand handler with no reads", () => {
      expect(count(safe)).toBe(1);
      expect(reads(safe)).toEqual([]);
    });
  });

  describe("2. useCallback-wrapped named handler", () => {
    const raw = `
      function F() {
        const clear = React.useCallback((err?: unknown) => {
          setPreview(null);
          toast(err.message);
        }, []);
        m.mutate(body, { onSuccess: apply, onError: clear });
      }`;
    const safe = `
      function F() {
        const clear = useCallback((err?: unknown) => { setPreview(null); }, []);
        m.mutate(body, { onError: clear });
      }`;
    it("looks through useCallback and reads the raw message", () => {
      expect(count(raw)).toBe(1);
      expect(reads(raw)).toEqual(["err.message"]);
    });
    it("counts a safe useCallback handler with no reads", () => {
      expect(count(safe)).toBe(1);
      expect(reads(safe)).toEqual([]);
    });
  });

  describe("3. .then(ok, onRejected)", () => {
    it("reads the second argument of a two-argument then on a mutateAsync call", () => {
      const src = `
        function F() {
          m.mutateAsync(body).then(() => done(), (err) => toast(err.message));
        }`;
      expect(count(src, "m.mutateAsync")).toBe(1);
      expect(reads(src, "m.mutateAsync")).toEqual(["err.message"]);
    });
    it("resolves a named rejection handler in the second argument", () => {
      const src = `
        function F() {
          const onRejected = (err: unknown) => toast(err.message);
          m.mutateAsync(body).then(() => done(), onRejected);
        }`;
      expect(count(src, "m.mutateAsync")).toBe(1);
      expect(reads(src, "m.mutateAsync")).toEqual(["err.message"]);
    });
  });

  describe("4. chained .mutateAsync(b).then(x).catch(h)", () => {
    it("counts and reads the catch handler at the end of a then chain", () => {
      const src = `
        function F() {
          m.mutateAsync(body)
            .then(() => onMoved())
            .catch((err) => toast(err.message));
        }`;
      expect(count(src, "m.mutateAsync")).toBe(1);
      expect(reads(src, "m.mutateAsync")).toEqual(["err.message"]);
    });
    it("counts a chained catch that reads no raw message (a call receiver is not a read)", () => {
      const src = `
        function F() {
          m.mutateAsync(body)
            .then(() => onMoved())
            .catch((e) => toast(refusalOf(e).message));
        }`;
      expect(count(src, "m.mutateAsync")).toBe(1);
      expect(reads(src, "m.mutateAsync")).toEqual([]);
    });
  });

  describe("5. try { await m.mutateAsync(b) } catch (err) { ... }", () => {
    it("treats the catch clause as the handler and reads the raw message", () => {
      const src = `
        async function F() {
          try {
            await m.mutateAsync(body);
          } catch (err) {
            toast(err.message);
          }
        }`;
      expect(count(src, "m.mutateAsync")).toBe(1);
      expect(reads(src, "m.mutateAsync")).toEqual(["err.message"]);
    });
    it("counts a catch with fixed copy and no reads", () => {
      const src = `
        async function F() {
          try {
            await m.mutateAsync(body);
          } catch {
            toast("Could not save.");
          }
        }`;
      expect(count(src, "m.mutateAsync")).toBe(1);
      expect(reads(src, "m.mutateAsync")).toEqual([]);
    });
  });

  describe("6. factory handlers `onError: guard(...)`", () => {
    // Ruling for this fixture: resolve ONE hop. A local `guard = (retry) => (err) => ...` is followed to the arrow it returns, so
    // the read inside is counted; a factory that cannot be resolved (imported) is still COUNTED as a handler with no reads.
    it("follows a local factory one hop to the returned arrow", () => {
      const src = `
        function F() {
          const guard = (retry: () => void) => (err: unknown) => {
            if (rw.handle(err, retry)) return;
            toast(err.message);
          };
          m.mutate(body, { onError: guard(() => go()) });
        }`;
      expect(count(src)).toBe(1);
      expect(reads(src)).toEqual(["err.message"]);
    });
    it("counts an unresolvable (imported) factory as one handler", () => {
      const src = `
        import { guard } from "./guard";
        function F() {
          m.mutate(body, { onError: guard(() => go()) });
        }`;
      expect(count(src)).toBe(1);
      expect(reads(src)).toEqual([]);
    });
  });

  describe("7. handler resolution is scoped, not first-match-in-file", () => {
    it("false positive: a raw same-named handler in another function must not be read", () => {
      const src = `
        function A() {
          const onError = (err: unknown) => toast(err.message);
          return onError;
        }
        function B() {
          const onError = () => toast("Could not save.");
          m.mutate(body, { onError });
        }`;
      expect(count(src)).toBe(1);
      expect(reads(src)).toEqual([]);
    });
    it("false negative: the raw handler in the calling function must be read, not the safe one above", () => {
      const src = `
        function A() {
          const onError = () => toast("Could not save.");
          return onError;
        }
        function B() {
          const onError = (err: unknown) => toast(err.message);
          m.mutate(body, { onError });
        }`;
      expect(count(src)).toBe(1);
      expect(reads(src)).toEqual(["err.message"]);
    });
  });

  describe("8. destructured `message` counts only on params[0]", () => {
    it("does NOT read a message destructured from the SECOND param", () => {
      const src = `
        function F() {
          m.mutate(body, { onError: (err, { message }) => toast(message) });
        }`;
      expect(count(src)).toBe(1);
      expect(reads(src)).toEqual([]);
    });
    it("reads a message destructured from the FIRST param (the error)", () => {
      const src = `
        function F() {
          m.mutate(body, { onError: ({ message }) => toast(message) });
        }`;
      expect(count(src)).toBe(1);
      expect(reads(src)).toEqual(["message"]);
    });
  });
});
