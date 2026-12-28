/** Moves the clock past the 0.6 s in which the Set cost windows drop clicks after a question comes up. */
export function aMomentLater() {
  const then = performance.now() + 1000;
  jest.spyOn(performance, "now").mockImplementation(() => then);
}
