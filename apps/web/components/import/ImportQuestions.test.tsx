import * as React from "react";
import userEvent from "@testing-library/user-event";
import type { ImportAsked } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import SettingsImportPage from "@/app/(dashboard)/settings/import/page";

/** W-3478: the invoices card of the import page as a person uses it, and the exact answers it sends. */
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
/** One array for good: the page's cards keep it in an effect. */
const mockNone: never[] = [];
jest.mock("@/lib/api/import-resolution", () => ({
  useIncompleteProducts: () => ({ data: mockNone, isLoading: false }),
  useCompleteSetup: () => ({ mutate: jest.fn() }),
}));
jest.mock("@/lib/api/numbering", () => ({
  ...jest.requireActual("@/lib/api/numbering"),
  useNumberingSettings: () => ({ data: mockNone, isLoading: false }),
  useUpdateNumbering: () => ({ mutate: jest.fn() }),
}));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

const post = apiClient.post as jest.Mock;
const name = (n: string) => ({
  key: `name:${n}`,
  text: `No customer is called "${n}", but some names are close. Who is it?`,
  choices: [
    { value: "c1", label: "Use Acme LLC" },
    { value: "new", label: "Add as a new customer" },
    { value: "skip", label: "Leave out" },
  ],
});
const answer = (over: Partial<ImportAsked> & { errors?: string[]; skipped?: number }) => ({
  data: {
    imported: 1,
    updated: 0,
    skipped: 0,
    errors: [],
    file: "hash-1",
    questions: [],
    report: [],
    ...over,
  },
});
const two = [name("acme"), name("birch")];
const firstRun = answer({
  questions: two,
  errors: [...two.map((q) => q.text), "INV-7: record a payment of $150.00 on the invoice."],
  report: [{ text: "INV-7: record a payment of $150.00 on the invoice.", invoiceId: "inv-7" }],
  skipped: 3,
});

const upload = async () => {
  renderWithProviders(<SettingsImportPage />);
  const card = screen
    .getByText(/Import invoices and line items from a CSV file/)
    .closest(".rounded-xl") as HTMLElement;
  const field = card.querySelector('input[type="file"]') as HTMLInputElement;
  await userEvent.upload(field, new File(["x"], "invoices.csv", { type: "text/csv" }));
  await userEvent.click(within(card).getByRole("button", { name: "Import Invoices" }));
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  return within(card);
};
const sent = (call: number) => {
  const form = post.mock.calls[call][1] as FormData;
  return {
    file: (form.get("file") as File).name,
    answers: form.has("answers") ? JSON.parse(form.get("answers") as string) : undefined,
  };
};

beforeEach(() => {
  post.mockReset();
  mockToast.mockReset();
});

describe("W-3478: the questions of an import", () => {
  it("both buttons for all names stand above the questions, in this order", async () => {
    post.mockResolvedValueOnce(firstRun);
    const card = await upload();
    const words = card.getByRole("region", { name: "Questions about this file" }).textContent!;
    const at = ["Add all as new customers", "Leave all out", two[0].text, "Finish import"].map(
      (w) => words.indexOf(w),
    );
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("Finish import sends the same file with the choices; an open question goes along empty", async () => {
    post.mockResolvedValueOnce(firstRun).mockResolvedValueOnce(
      answer({
        questions: [two[1]],
        errors: [two[1].text],
        report: [{ text: "INV-8 is already here. Nothing was changed." }],
      }),
    );
    const card = await upload();
    expect(card.getByRole("button", { name: "Finish import" })).toBeDisabled();
    await userEvent.click(card.getAllByRole("radio", { name: "Use Acme LLC" })[0]);
    await userEvent.click(card.getByRole("button", { name: "Finish import" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect([sent(0), sent(1)]).toEqual([
      { file: "invoices.csv", answers: undefined },
      {
        file: "invoices.csv",
        answers: { file: "hash-1", choices: { "name:acme": "c1", "name:birch": "" } },
      },
    ]);
    // the first run's line stays, the answered question is gone, the open one is asked again
    await card.findByText(/INV-8 is already here/);
    expect(card.getByText(/INV-7: record a payment/)).toBeInTheDocument();
    expect(card.queryByText(two[0].text)).toBeNull();
    expect(card.getAllByText(two[1].text)).toHaveLength(1);
  });

  it("Add all as new customers answers every name", async () => {
    post.mockResolvedValue(firstRun);
    const card = await upload();
    await userEvent.click(card.getByRole("button", { name: "Add all as new customers" }));
    await userEvent.click(card.getByRole("button", { name: "Finish import" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(sent(1).answers.choices).toEqual({ "name:acme": "new", "name:birch": "new" });
  });

  it("the list is open, whole, without a limit, links to the invoice, and the toast warns", async () => {
    post.mockResolvedValueOnce(firstRun);
    const card = await upload();
    expect(mockToast.mock.calls[0][0].variant).toBe("warning");
    expect(card.getByText("1 row to look at")).toBeInTheDocument();
    const line = card.getByText(/INV-7: record a payment of \$150.00/);
    expect(line.className).not.toContain("truncate");
    expect(card.getByRole("link", { name: "Open the invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-7",
    );
  });

  it("25 rows are all listed, and the list still folds", async () => {
    const errors = Array.from({ length: 25 }, (_, i) => `INV-${i}: import failed`);
    post.mockResolvedValueOnce(answer({ errors, skipped: 25 }));
    const card = await upload();
    expect(card.getAllByText(/import failed/)).toHaveLength(25);
    await userEvent.click(card.getByRole("button", { name: "25 rows to look at" }));
    expect(card.queryByText(/import failed/)).toBeNull();
  });

  it("a file where every row was written says so in green, without a list", async () => {
    post.mockResolvedValueOnce(answer({}));
    const card = await upload();
    expect(mockToast.mock.calls[0][0]).toMatchObject({
      title: "Invoices imported",
      variant: "success",
    });
    expect(card.queryByText(/to look at/)).toBeNull();
  });
});
