import { Process, Processor } from "@nestjs/bull";
import { Injectable } from "@nestjs/common";
import type { Job } from "bull";
import { runAtPlace } from "../common/call-place";
import { BuyerAuthService } from "./buyer-auth.service";

export type BuyerPasswordResetJob = { email: string };

/** Prepares and sends the buyer password-reset emails that `BuyerAuthService.requestPasswordReset` queued. */
@Injectable()
// the queue name is a literal, like the other processors
@Processor("buyer-account-mail")
export class BuyerAccountMailProcessor {
  constructor(private readonly buyerAuth: BuyerAuthService) {}

  @Process("password-reset")
  async passwordReset(job: Job<BuyerPasswordResetJob>): Promise<void> {
    return runAtPlace("buyer-account-mail.password-reset", async () => {
      await this.buyerAuth.issuePasswordReset(job.data.email);
    });
  }
}
