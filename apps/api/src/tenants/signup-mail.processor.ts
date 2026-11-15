import { Process, Processor } from "@nestjs/bull";
import { Injectable } from "@nestjs/common";
import type { Job } from "bull";
import { runAtPlace } from "../common/call-place";
import { TenantsService } from "./tenants.service";

export type SignupResendJob = { email: string };

/** Prepares and sends the sign-up link emails that `TenantsService.resendVerification` queued. */
@Injectable()
// the queue name is a literal, like the other processors
@Processor("signup-mail")
export class SignupMailProcessor {
  constructor(private readonly tenants: TenantsService) {}

  @Process("resend-verification")
  async resendVerification(job: Job<SignupResendJob>): Promise<void> {
    return runAtPlace("signup-mail.resend-verification", async () => {
      await this.tenants.sendVerificationAgain(job.data.email);
    });
  }
}
