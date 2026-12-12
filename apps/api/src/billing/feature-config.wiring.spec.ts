/**
 * W-1954 A1 small fix 2: the mode PUT's hash check must be wired in the REAL Nest container. The first version
 * imported FeatureChangeService type-only and marked it @Optional, so Nest injected nothing and every save that
 * sent `expected` answered 503. A hand-built controller (`new`) never saw that; this compiles the DI graph.
 */
import "reflect-metadata";
import { ConflictException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { FeatureConfigController } from "./feature-config.controller";
import { FeatureConfigService } from "./feature-config.service";
import { FeatureChangeService } from "../platform-admin/feature-change.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { SuperAdminGuard } from "../tenant/super-admin.guard";
import { API_ERROR_CODES } from "../common/api-error-codes";

describe("W-1954 A1: FeatureConfigController is wired to FeatureChangeService", () => {
  it("a mode save with a stale expected returns 409 STALE through the real container, not 503", async () => {
    const set = jest.fn();
    const assertFresh = jest.fn(async () => {
      throw new ConflictException({ code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED });
    });
    const mod = await Test.createTestingModule({
      controllers: [FeatureConfigController],
      providers: [
        { provide: FeatureConfigService, useValue: { set, getState: jest.fn() } },
        { provide: FeatureChangeService, useValue: { assertFresh } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(SuperAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const c = mod.get(FeatureConfigController);
    expect((c as unknown as { featureChanges?: unknown }).featureChanges).toBeDefined();
    await expect(
      c.setState(
        "t-acme",
        "orders_inline_returns",
        { mode: "standard", reason: "r", expected: "old" },
        {
          sub: "a1",
        } as never,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(set).not.toHaveBeenCalled();
  });
});
