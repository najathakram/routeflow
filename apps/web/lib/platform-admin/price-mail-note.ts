/** W-3090: what a plan save did about the business's price mail (`notice` of PATCH /platform-admin/tenants/:id/plan). */
interface PlanSaved {
  notice?: "sent" | "skipped" | "no_recipients" | "failed" | "none";
  /** The plan the business is on after the save. */
  plan?: string;
}

/** The words after "Plan changed to X."; empty when no mail was due. */
export function priceMailNote(saved: PlanSaved, picked: string): string {
  if (saved.notice === "sent") return " The business was emailed its new price.";
  if (saved.notice === "no_recipients")
    return " No email was sent: the business has no active admin.";
  if (saved.notice !== "failed") return "";
  // moved at once: the business page does not offer the plan it is on
  return saved.plan === picked
    ? " The email could not be sent. Save the same plan again from the Tenants list to resend it."
    : " The email could not be sent. Save again to resend it.";
}

/** The same for a bulk move, in counts; null when no mail was due. */
export function bulkPriceMailNote(all: PlanSaved[]): string | null {
  const count = (notice: PlanSaved["notice"]) => all.filter((s) => s.notice === notice).length;
  const [sent, failed, nobody] = [count("sent"), count("failed"), count("no_recipients")];
  const lines = [
    sent === 1 && "1 business was emailed its new price.",
    sent > 1 && `${sent} businesses were emailed their new price.`,
    failed === 1 && "1 email could not be sent. Save again to resend it.",
    failed > 1 && `${failed} emails could not be sent. Save again to resend them.`,
    nobody === 1 && "1 business has no active admin to email.",
    nobody > 1 && `${nobody} businesses have no active admin to email.`,
  ].filter(Boolean);
  return lines.length ? lines.join(" ") : null;
}
