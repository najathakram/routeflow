jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));

import { ConfigService } from "@nestjs/config";
import * as nodemailer from "nodemailer";
import { EncryptionService } from "../common/encryption.service";
import { ENCRYPTED_FORMAT } from "../common/secret-at-rest";
import { EmailService } from "../email/email.service";
import { TenantsService } from "./tenants.service";

/**
 * W-1181: the legacy per-business SMTP password (`TenantConfig.smtpPassword`) is stored the way the AI keys are, with
 * the REAL EncryptionService (no stub): every write is ciphertext, the send path decrypts it, a row written before
 * encryption (plain text) still reads, and no response of the email-config API carries the password in any form.
 * The backfill of old plain-text rows is `scripts/encrypt-legacy-secrets.mjs` (owner-run, dry run first).
 */
const PLAIN = "acme-smtp-PLAINTEXT-pw-7781";
const cipher = new EncryptionService({
  get: (k: string) => (k === "ENCRYPTION_KEY" ? "ef".repeat(32) : undefined),
} as unknown as ConfigService);

const BASE = {
  tenantId: "t-acme",
  smtpHost: "smtp.example.com",
  smtpPort: 587,
  smtpSecure: false,
  smtpUser: "billing@example.com",
  smtpFromName: "Acme",
  smtpFromEmail: "billing@example.com",
};

/** TenantsService over an in-memory TenantConfig row, with the real cipher. */
function tenants(row: Record<string, unknown>) {
  const prisma = {
    tenantConfig: {
      findFirst: jest.fn(async () => ({ ...row })),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(row, data);
        return { ...row };
      }),
    },
  } as any;
  const config = { get: () => "tenant-smtp-at-rest-test-secret-0123456789" } as any;
  return new TenantsService(prisma, cipher, {} as any, {} as any, config, {} as any);
}

/** EmailService whose only SMTP source is the legacy TenantConfig row (no Settings store rows), real cipher. */
function email(row: Record<string, unknown>) {
  const prisma = {
    getTenantId: () => "t-acme",
    tenant: { findUnique: jest.fn().mockResolvedValue({ class: "PRODUCTION" }) },
    forTenant: () => ({
      systemConfig: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    }),
    tenantConfig: { findFirst: jest.fn().mockResolvedValue({ ...row }) },
    user: { findFirst: jest.fn().mockResolvedValue(null) },
  } as any;
  const mailboxSend = {
    trySend: jest
      .fn()
      .mockResolvedValue({ delivered: false, transport: "mailbox", error: "not_connected" }),
  } as any;
  return new EmailService(
    { get: () => undefined } as any,
    prisma,
    cipher,
    mailboxSend,
    { record: jest.fn() } as any,
    {} as any,
  );
}

/** The password the SMTP transport was built with on one send. */
async function sentWithPassword(row: Record<string, unknown>): Promise<string | undefined> {
  const createTransport = nodemailer.createTransport as jest.Mock;
  createTransport.mockReset();
  createTransport.mockReturnValue({ sendMail: jest.fn().mockResolvedValue({ messageId: "m1" }) });
  const res = await email(row).send({
    tenantId: "t-acme",
    to: "customer@example.com",
    subject: "Invoice",
    html: "<p>x</p>",
  });
  expect(res).toMatchObject({ delivered: true, transport: "smtp" });
  return createTransport.mock.calls[0]?.[0]?.auth?.pass;
}

describe("W-1181: TenantConfig.smtpPassword at rest", () => {
  it("1. round trip: a save stores ciphertext (never the password), and a send decrypts it back", async () => {
    const row: Record<string, unknown> = { ...BASE, smtpPassword: null };
    await tenants(row).updateEmailConfig("t-acme", { smtpPassword: PLAIN } as any);
    const stored = row.smtpPassword as string;
    expect(stored).toMatch(ENCRYPTED_FORMAT);
    expect(stored).not.toContain(PLAIN);
    expect(cipher.decrypt(stored)).toBe(PLAIN);
    expect(await sentWithPassword(row)).toBe(PLAIN);
  });

  it("2. legacy read: a row written before encryption (plain text) still sends with that password", async () => {
    const row = { ...BASE, smtpPassword: "legacy-plain-smtp-pw" };
    expect(row.smtpPassword).not.toMatch(ENCRYPTED_FORMAT);
    expect(await sentWithPassword(row)).toBe("legacy-plain-smtp-pw");
  });

  it("3. no leak: neither the read nor the save response carries the password, plain or encrypted", async () => {
    const row: Record<string, unknown> = { ...BASE, smtpPassword: null };
    const svc = tenants(row);
    const saved = await svc.updateEmailConfig("t-acme", { smtpPassword: PLAIN } as any);
    const read = await svc.getEmailConfig("t-acme");
    const stored = row.smtpPassword as string;
    for (const res of [saved, read]) {
      const text = JSON.stringify(res);
      expect(text).not.toContain(PLAIN);
      expect(text).not.toContain(stored);
      expect(Object.keys(res)).not.toContain("smtpPassword");
      expect(res).toMatchObject({ smtpPasswordSet: true });
    }
  });
});
