import { Global, Module } from "@nestjs/common";
import { BullModule } from "@nestjs/bull";
import {
  BUYER_ACCOUNT_MAIL_QUEUE,
  SIGNUP_MAIL_QUEUE,
  STAFF_ACCOUNT_MAIL_QUEUE,
} from "./address-request-queue";

/**
 * B1326: the three account-mail queues, registered once and only by `AppModule`. Global so `AuthService`,
 * `BuyerAuthService` and `TenantsService` (each `@Optional() @InjectQueue`) receive them in the app. Kept out of
 * `AuthModule`, `BuyerModule` and `TenantsModule` so a script-only graph that reaches those modules (SA-1027,
 * `catalog-copy.module.spec.ts`) holds no Bull queue and opens no Redis client; there the queues are absent and a
 * request logs "Could not queue" instead of sending.
 */
@Global()
@Module({
  imports: [
    // One run per job: a worker that dies mid-job is never re-run (Bull's default maxStalledCount is 1), so a reset never
    // mails a second link that kills the first.
    BullModule.registerQueue(
      ...[STAFF_ACCOUNT_MAIL_QUEUE, BUYER_ACCOUNT_MAIL_QUEUE, SIGNUP_MAIL_QUEUE].map((name) => ({
        name,
        settings: { maxStalledCount: 0 },
      })),
    ),
  ],
  exports: [BullModule],
})
export class AccountMailQueuesModule {}
