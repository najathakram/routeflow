/**
 * W-1869: Express matches routes in registration order, and InvoicesController declares `GET payments/:paymentId`. A
 * literal `payments/<word>` route on a controller registered AFTER it ("methods") was read as a payment id and answered
 * 404. payment-method-rules.spec.ts calls the controller method directly, so it never saw the router. This spec goes
 * through the real router with the module's own controllers array, in its registered order.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { UserRole } from "@prisma/client";
import request from "supertest";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InvoicesModule } from "./invoices.module";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { UpdateFromOrderService } from "./update-from-order";
import { InvoiceCustomerMove } from "./invoice-customer-move";
import { InvoiceReminderEmailService } from "./invoice-reminder-email";
import { PaymentKeyStatusService } from "./payment-key-status.service";
import { PaymentAllocationService } from "./payment-allocation.service";

@Injectable()
class AllowAll implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    ctx.switchToHttp().getRequest().user = {
      sub: "op1",
      tenantId: "acme",
      role: UserRole.OPERATOR,
    };
    return true;
  }
}

describe("W-1869: GET /invoices/payments/<word> routes reach their own handler", () => {
  const findPaymentById = jest.fn();
  const resolve = jest.fn();
  let app: import("@nestjs/common").INestApplication;

  beforeAll(async () => {
    // The module's real controllers array, in its registered order: the order is the thing under test.
    const controllers = Reflect.getMetadata("controllers", InvoicesModule) as any[];
    const mod = await Test.createTestingModule({
      controllers,
      providers: [
        { provide: InvoicesService, useValue: { findPaymentById } },
        { provide: InvoicePdfService, useValue: {} },
        { provide: UpdateFromOrderService, useValue: {} },
        { provide: InvoiceCustomerMove, useValue: {} },
        { provide: InvoiceReminderEmailService, useValue: {} },
        { provide: PaymentKeyStatusService, useValue: {} },
        { provide: PaymentAllocationService, useValue: {} },
        { provide: PolicyService, useValue: { resolve } },
        { provide: PrismaService, useValue: {} }, // W-1649: AdvanceBounceController reads and writes through it
        { provide: SystemConfigService, useValue: {} }, // W-3656: InvoiceSoldController reads the product lines
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(AllowAll)
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    await listenOnLoopback(app);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    findPaymentById.mockReset();
    resolve.mockReset();
    resolve.mockResolvedValue(null);
    findPaymentById.mockResolvedValue({ id: "p1" });
  });

  it("GET /invoices/payments/methods is answered by PaymentAllocationController, not read as a payment id", async () => {
    await request(app.getHttpServer()).get("/invoices/payments/methods").expect(200);
    expect(resolve).toHaveBeenCalledWith("acme", "invoicing.paymentMethods");
    expect(findPaymentById).not.toHaveBeenCalled();
  });

  it("GET /invoices/payments/<id> still reaches the payment reader", async () => {
    const id = "0b9f7c1e-5d3a-4c1b-9a77-2f6f1c0e8a11";
    await request(app.getHttpServer()).get(`/invoices/payments/${id}`).expect(200);
    expect(findPaymentById).toHaveBeenCalledWith(id);
    expect(resolve).not.toHaveBeenCalled();
  });
});
