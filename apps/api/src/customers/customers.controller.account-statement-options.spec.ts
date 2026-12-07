import { CustomersController } from "./customers.controller";

/** W-1475 PR-A: the staff account-statement route adds the grouped `statement` only when an option is sent. */
describe("CustomersController.getAccountStatement options", () => {
  const doc = { openBalance: 100 };
  const view = { kind: "OPEN", sections: [] };
  function make() {
    const customersService = { getAccountStatement: jest.fn().mockResolvedValue(doc) };
    const statementView = {
      forCustomer: jest.fn().mockResolvedValue(view),
      check: jest.fn().mockResolvedValue(undefined),
    };
    const statementPdf = { generateCurrent: jest.fn().mockResolvedValue("https://x/pdf") };
    const statementEmail = { send: jest.fn().mockResolvedValue({ success: true }) };
    const controller = new CustomersController(
      customersService as any,
      {} as any,
      statementPdf as any,
      statementEmail as any,
      statementView as any,
    );
    return { controller, customersService, statementView, statementPdf, statementEmail };
  }

  it("with no option answers the document unchanged and reads no view", async () => {
    const { controller, statementView } = make();
    await expect(controller.getAccountStatement("c1", {})).resolves.toBe(doc);
    expect(statementView.forCustomer).not.toHaveBeenCalled();
  });

  it("with an option adds the statement, after the customer lookup", async () => {
    const { controller, customersService, statementView } = make();
    const out = await controller.getAccountStatement("c1", { asOf: "2026-11-30" });
    expect(customersService.getAccountStatement).toHaveBeenCalledWith("c1", { staff: true });
    expect(statementView.forCustomer).toHaveBeenCalledWith("c1", { asOf: "2026-11-30" });
    expect(out).toEqual({ ...doc, statement: view });
  });

  it("checks the options before the pdf is made and before the email is sent", async () => {
    const { controller, statementView, statementPdf, statementEmail } = make();
    statementView.check.mockRejectedValueOnce(new Error("STATEMENT_DATE_AFTER_TODAY"));
    await expect(controller.getAccountStatementPdf("c1", { asOf: "2099-01-01" })).rejects.toThrow();
    expect(statementPdf.generateCurrent).not.toHaveBeenCalled();
    statementView.check.mockRejectedValueOnce(new Error("STATEMENT_RANGE_INVERTED"));
    await expect(
      controller.sendAccountStatementEmail("c1", {
        kind: "ACTIVITY",
        from: "2026-12-02",
        to: "2026-12-01",
      }),
    ).rejects.toThrow();
    expect(statementEmail.send).not.toHaveBeenCalled();
  });
});
