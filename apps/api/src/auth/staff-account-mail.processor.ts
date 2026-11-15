import { Process, Processor } from "@nestjs/bull";
import { Injectable } from "@nestjs/common";
import type { Job } from "bull";
import { runAtPlace } from "../common/call-place";
import { AuthService } from "./auth.service";

export type StaffPasswordResetJob = {
  email: string;
  surface: "web" | "mobile";
  tenantId?: string;
};

/** Prepares and sends the staff password-reset emails that `AuthService.requestPasswordReset` queued. */
@Injectable()
// the queue name is a literal, like the other processors
@Processor("staff-account-mail")
export class StaffAccountMailProcessor {
  constructor(private readonly auth: AuthService) {}

  @Process("password-reset")
  async passwordReset(job: Job<StaffPasswordResetJob>): Promise<void> {
    return runAtPlace("staff-account-mail.password-reset", async () => {
      const { email, surface, tenantId } = job.data;
      await this.auth.issuePasswordResets(email, surface, tenantId);
    });
  }
}
