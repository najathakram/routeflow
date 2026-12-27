import { ImportController } from "./import.controller";

/** W-1504 R9 (#4702 R-588 Q1): the product import hands the token's impersonator to the service, never drops it. */
describe("ImportController.importProducts: the support session reaches the import", () => {
  const build = () => {
    const importService = { importProducts: jest.fn(async () => ({ imported: 0 })) };
    const controller = new ImportController(importService as never, {} as never);
    return { controller, importService };
  };
  const file = { buffer: Buffer.from("Item Name,SKU\n"), originalname: "items.csv" } as never;

  it("a support-run apply passes impersonatedBy with the importing user", async () => {
    const { controller, importService } = build();
    await controller.importProducts(file, { sub: "user-1", impersonatedBy: "sa-1" } as never);
    expect(importService.importProducts).toHaveBeenCalledWith(
      expect.any(Buffer),
      "user-1",
      expect.objectContaining({
        impersonatedBy: "sa-1",
        fileName: "items.csv",
        allowBackground: true,
      }),
    );
  });

  it("a staff token passes impersonatedBy null", async () => {
    const { controller, importService } = build();
    await controller.importProducts(file, { sub: "user-1" } as never, "true");
    expect(importService.importProducts).toHaveBeenCalledWith(
      expect.any(Buffer),
      "user-1",
      expect.objectContaining({ impersonatedBy: null, dryRun: true }),
    );
  });

  it("W-3297: the answer to the cost question reaches the import", async () => {
    const { controller, importService } = build();
    await controller.importProducts(file, { sub: "user-1" } as never, "false", "box" as never);
    expect(importService.importProducts).toHaveBeenCalledWith(
      expect.any(Buffer),
      "user-1",
      expect.objectContaining({ costIsPer: "box" }),
    );
  });

  it("W-3297: the choices per row reach the import", async () => {
    const { controller, importService } = build();
    await controller.importProducts(
      file,
      { sub: "user-1" } as never,
      "true",
      undefined,
      '{"3":"piece"}',
    );
    expect(importService.importProducts).toHaveBeenCalledWith(
      expect.any(Buffer),
      "user-1",
      expect.objectContaining({ costRows: { 3: "piece" } }),
    );
  });
});
