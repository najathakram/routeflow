import { Process, Processor } from "@nestjs/bull";
import { Injectable, Logger } from "@nestjs/common";
import type { Job } from "bull";
import { runAtPlace } from "../common/call-place";
import { runLoggingFailure } from "../common/address-request-queue";
import { AuthService } from "./auth.service";

export type StaffPasswordResetJob = {
  email: string;
  surface: "web" | "mobile";
  tenantId?: string;
};

/** Prepares and sends the staff password-reset emails that `AuthService.requestPasswordReset` queued. */
@Injectable()
// the queue and job names are literals (the job pin reads them as text); app-module-compile.spec.ts pins that they match the service's
@Processor("staff-account-mail")
export class StaffAccountMailProcessor {
  private readonly logger = new Logger(StaffAccountMailProcessor.name);

  constructor(private readonly auth: AuthService) {}

  @Process("password-reset")
  async passwordReset(job: Job<StaffPasswordResetJob>): Promise<void> {
    return runAtPlace("staff-account-mail.password-reset", async () => {
      const { email, surface, tenantId } = job.data;
      await runLoggingFailure(this.logger, "staff-account-mail", "password-reset", job.id, () =>
        this.auth.issuePasswordResets(email, surface, tenantId),
      );
    });
  }
}
