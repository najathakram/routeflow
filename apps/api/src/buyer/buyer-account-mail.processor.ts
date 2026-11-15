import { Process, Processor } from "@nestjs/bull";
import { Injectable, Logger } from "@nestjs/common";
import type { Job } from "bull";
import { runAtPlace } from "../common/call-place";
import { runLoggingFailure } from "../common/address-request-queue";
import { BuyerAuthService } from "./buyer-auth.service";

export type BuyerPasswordResetJob = { email: string };

/** Prepares and sends the buyer password-reset emails that `BuyerAuthService.requestPasswordReset` queued. */
@Injectable()
// the queue and job names are literals (the job pin reads them as text); app-module-compile.spec.ts pins that they match the service's
@Processor("buyer-account-mail")
export class BuyerAccountMailProcessor {
  private readonly logger = new Logger(BuyerAccountMailProcessor.name);

  constructor(private readonly buyerAuth: BuyerAuthService) {}

  @Process("password-reset")
  async passwordReset(job: Job<BuyerPasswordResetJob>): Promise<void> {
    return runAtPlace("buyer-account-mail.password-reset", async () => {
      await runLoggingFailure(this.logger, "buyer-account-mail", "password-reset", job.id, () =>
        this.buyerAuth.issuePasswordReset(job.data.email),
      );
    });
  }
}
