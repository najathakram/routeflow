/**
 * W-2258 (#1557 / B223): `GET /returns?limit=` is clamped at the controller. The most any caller asks for is 500 (the web
 * returns page's KPI fetch), so 500 is the ceiling; a bigger value used to multiply the per-row refund-estimate join unbounded.
 */
import { ReturnsController } from "./returns.controller";
import { RETURNS_LIST_MAX_LIMIT } from "./returns.controller";

describe("ReturnsController#findAll limit clamp (W-2258)", () => {
  const findAllForUser = jest.fn().mockResolvedValue({ data: [], meta: {} });
  const user = { sub: "u1", role: "OPERATOR" } as any;
  const controller = new ReturnsController(
    { findAllForUser } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const call = (limit?: string) =>
    controller.findAll(
      user,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      limit,
    );
  const sent = () => findAllForUser.mock.calls.at(-1)![1].limit;

  beforeEach(() => findAllForUser.mockClear());

  it.each([
    ["1000000", 500],
    ["501", 500],
    ["500", 500],
    ["50", 50],
    [undefined, 20],
  ])("limit %s reaches the service as %s", async (raw, expected) => {
    await call(raw);
    expect(sent()).toBe(expected);
  });

  it("the ceiling covers the largest caller (web KPI fetch asks for 500)", () => {
    expect(RETURNS_LIST_MAX_LIMIT).toBeGreaterThanOrEqual(500);
  });
});
