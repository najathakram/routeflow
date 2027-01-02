import { ReturnsController } from "./returns.controller";

/** W-3345: `alreadyBack` (which other line a returned piece counts for) is the office's own note, never a customer's. */
describe("a return's stock note", () => {
  const ret = () => ({ id: "r1", items: [{ id: "i1", qty: 2, alreadyBack: [{ lineId: "l1" }] }] });
  const page = () => ({ data: [ret(), ret()], meta: { total: 2 } });
  const service = {
    create: async () => ret(),
    findAllForUser: async () => page(),
    findOneForUser: async () => ret(),
    cancel: async () => ret(),
  };
  const controller = new ReturnsController(
    service as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const answers: Record<string, (user: any) => Promise<unknown>> = {
    create: (user) => controller.create({} as any, user),
    list: (user) => controller.findAll(user),
    detail: (user) => controller.findOne("r1", user),
    cancel: (user) => controller.cancel("r1", user),
  };

  it.each(Object.keys(answers))(
    "%s: left out for a customer, there for the office",
    async (name) => {
      const customer = JSON.stringify(await answers[name]({ sub: "u", role: "CUSTOMER" }));
      expect(customer).toContain('"qty":2');
      expect(customer).not.toContain("alreadyBack");
      expect(JSON.stringify(await answers[name]({ sub: "u", role: "OPERATOR" }))).toContain(
        "alreadyBack",
      );
    },
  );
});
