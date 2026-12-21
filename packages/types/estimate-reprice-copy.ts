/**
 * W-2474: an estimate priced before estimates carried tax cannot be emailed until it is re-priced. The next step
 * differs by state: Edit works only on a DRAFT, so a SENT estimate is turned back to a draft first. One sentence per
 * state, built here for the API (the refusal message) and the web (which shows it only when it matches exactly).
 */
const LEAD = "This estimate was priced before estimates carried tax. ";

export const ESTIMATE_REPRICE_DRAFT_COPY = LEAD + "Open Edit and save it to re-price.";
export const ESTIMATE_REPRICE_SENT_COPY =
  LEAD + "Turn it back to a draft, then save it. This makes a new revision at today's prices.";
/** Shown when the server's sentence is not one of the two above. */
export const ESTIMATE_REPRICE_FALLBACK_COPY = LEAD + "Re-price it, then try emailing again.";

export const estimateRepriceCopy = (status: string): string =>
  status === "SENT" ? ESTIMATE_REPRICE_SENT_COPY : ESTIMATE_REPRICE_DRAFT_COPY;
