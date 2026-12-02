import "reflect-metadata";
import { BullModule, getQueueOptionsToken } from "@nestjs/bull";
import type { DynamicModule, FactoryProvider } from "@nestjs/common";
import { AccountMailQueuesModule } from "./account-mail-queues.module";
import {
  BUYER_ACCOUNT_MAIL_QUEUE,
  SIGNUP_MAIL_QUEUE,
  STAFF_ACCOUNT_MAIL_QUEUE,
} from "./address-request-queue";

/**
 * B1326 (R-691 LOW 3): an account-mail job runs once. Bull's default `maxStalledCount: 1` re-runs a job whose worker
 * died mid-run even with `attempts: 1`; for a reset that re-run mails a second link and kills the first. Each queue
 * is registered with `maxStalledCount: 0`. Read from the module's own registration, so a queue added or rewired
 * without the setting fails here.
 */
describe("AccountMailQueuesModule", () => {
  const registration = (
    Reflect.getMetadata("imports", AccountMailQueuesModule) as DynamicModule[]
  ).find((m) => m.module === BullModule);
  const optionsOf = (name: string): Record<string, any> => {
    const provider = (registration?.providers ?? []).find(
      (p) => (p as FactoryProvider).provide === getQueueOptionsToken(name),
    ) as FactoryProvider | undefined;
    if (!provider) throw new Error(`queue ${name} is not registered by AccountMailQueuesModule`);
    return provider.useFactory({ getDependencyRef: () => ({}) });
  };

  it.each([STAFF_ACCOUNT_MAIL_QUEUE, BUYER_ACCOUNT_MAIL_QUEUE, SIGNUP_MAIL_QUEUE])(
    "%s never re-runs a stalled job (maxStalledCount 0)",
    (name) => {
      expect(optionsOf(name).settings?.maxStalledCount).toBe(0);
    },
  );
});
