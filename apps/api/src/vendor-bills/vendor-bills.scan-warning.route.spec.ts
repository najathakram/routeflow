/**
 * W-3070: on the bill scan route, a warning lookup that fails or times out leaves the scan as it was: 201 with its
 * lines, and no warning. The stand-in's lookup rejects, as the real one does on a database time limit.
 */
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { AddonGuard } from "../billing/addon.guard";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { VendorBillsController } from "./vendor-bills.controller";
import { VendorBillsService } from "./vendor-bills.service";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require("supertest");

jest.setTimeout(60_000);

describe("POST /vendor-bills/scan-invoice when the warning lookup fails", () => {
  let app: INestApplication;
  const scanned = { scanId: "scan-1", items: [{ extractedName: "Widget", qty: 5 }] };

  beforeAll(async () => {
    const builder = Test.createTestingModule({
      controllers: [VendorBillsController],
      providers: [
        {
          provide: VendorBillsService,
          useValue: {
            scanInvoice: async () => scanned,
            sameLinesBills: async () => {
              throw new Error("canceling statement due to statement timeout");
            },
          },
        },
      ],
    });
    for (const guard of [JwtAuthGuard, RolesGuard, AddonGuard, PlanFlagGuard]) {
      builder.overrideGuard(guard).useValue({
        canActivate: (context: any) => {
          context.switchToHttp().getRequest().user = { id: "u1" };
          return true;
        },
      });
    }
    app = (await builder.compile()).createNestApplication();
    await listenOnLoopback(app);
  });

  afterAll(async () => await app.close());

  it("answers 201 with its lines and no warning", async () => {
    const res = await request(app.getHttpServer())
      .post("/vendor-bills/scan-invoice")
      .attach("images", Buffer.from("%PDF-1.4"), {
        filename: "bill.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ...scanned, sameLinesBills: [] });
  });
});
