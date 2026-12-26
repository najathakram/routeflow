import { Process, Processor } from "@nestjs/bull";
import { Injectable, Logger } from "@nestjs/common";
import type { Job } from "bull";
import { runAtPlace } from "../common/call-place";
import { runLoggingFailure } from "../common/address-request-queue";
import { TenantsService, type SignupResendOptions } from "./tenants.service";

export type SignupResendJob = { email: string } & SignupResendOptions;

/** Prepares and sends the sign-up link emails that `TenantsService.resendVerification` and "Forgot password" queued. */
@Injectable()
// the queue and job names are literals (the job pin reads them as text); app-module-compile.spec.ts pins that they match the service's
@Processor("signup-mail")
export class SignupMailProcessor {
  private readonly logger = new Logger(SignupMailProcessor.name);

  constructor(private readonly tenants: TenantsService) {}

  @Process("resend-verification")
  async resendVerification(job: Job<SignupResendJob>): Promise<void> {
    const { email, ...options } = job.data;
    return runAtPlace("signup-mail.resend-verification", async () => {
      await runLoggingFailure(this.logger, "signup-mail", "resend-verification", job.id, () =>
        this.tenants.sendVerificationAgain(email, options),
      );
    });
  }
}
