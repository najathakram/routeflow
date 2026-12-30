import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { seedSession } from "@/test-utils/session";
import { printPdfBlob } from "@/lib/print-pdf-blob";
import { downloadCsvBlob } from "@/lib/export";
import { CreditMemoPaperActions } from "./CreditMemoPaperActions";

// W-3658: Email, Print and PDF for a credit memo, in the invoice page's order. "Emailed" is said only when the server
// says it was sent, and every error line is our own.
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn() },
}));
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
jest.mock("@/lib/print-pdf-blob", () => ({ printPdfBlob: jest.fn() }));
jest.mock("@/lib/export", () => ({ downloadCsvBlob: jest.fn() }));

const get = apiClient.get as jest.Mock;
const post = apiClient.post as jest.Mock;
const memo = { id: "cn-1", creditNoteNumber: "CN-0001", status: "ISSUED" as const };
const refused = (status: number, code: string) => ({
  response: { status, data: { code, message: "RAW SERVER TEXT" } },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDenied = [];
  get.mockResolvedValue({ data: {} }); // the providers read preferences on mount
  seedSession("OPERATOR");
});
afterEach(() => seedSession(null));

const email = () => userEvent.click(screen.getByRole("button", { name: "Email credit memo" }));

describe("CreditMemoPaperActions (W-3658)", () => {
  it("shows Email, Print and PDF in the invoice page's order", () => {
    renderWithProviders(<CreditMemoPaperActions memo={memo} />);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Email credit memo",
      "Print",
      "PDF",
    ]);
  });

  it("a void memo prints and downloads but is not emailed", () => {
    renderWithProviders(<CreditMemoPaperActions memo={{ ...memo, status: "VOID" }} />);
    expect(screen.queryByRole("button", { name: "Email credit memo" })).toBeNull();
    expect(screen.getByRole("button", { name: "Print" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "PDF" })).toBeInTheDocument();
  });

  it("staff without Finance print and download, and get no Email button", () => {
    mockDenied = ["FINANCE"];
    renderWithProviders(<CreditMemoPaperActions memo={memo} />);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Print", "PDF"]);
  });

  it("sends only on a press, and says where it went", async () => {
    post.mockResolvedValue({ data: { success: true, sentTo: "orders@acme.test" } });
    renderWithProviders(<CreditMemoPaperActions memo={memo} />);
    expect(post).not.toHaveBeenCalled();
    await email();
    expect(await screen.findByText("Credit memo emailed")).toBeInTheDocument();
    expect(screen.getByText("Sent to orders@acme.test.")).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith("/credit-notes/cn-1/send-email");
  });

  it.each([
    ["INVOICE_RECIPIENT_MISSING", "No email on file", /add an email address to this customer/i],
    ["EMAIL_SEND_FAILED", "Credit memo not emailed", /the email couldn't be sent/i],
    ["CREDIT_NOTE_VOID_NOT_EDITABLE", "Credit memo not emailed", /this credit memo is void/i],
    ["EMAIL_NOT_CONFIGURED", "Email isn't set up yet", /ask an account admin/i],
  ])("%s: our own words, never 'emailed', never the server's text", async (code, title, line) => {
    post.mockRejectedValue(refused(400, code));
    renderWithProviders(<CreditMemoPaperActions memo={memo} />);
    await email();
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.queryByText("Credit memo emailed")).toBeNull();
    expect(screen.queryByText(/RAW SERVER TEXT/)).toBeNull();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("an admin with no email set up is taken to Settings, Email", async () => {
    seedSession("TENANT_ADMIN");
    post.mockRejectedValue(refused(400, "EMAIL_NOT_CONFIGURED"));
    renderWithProviders(<CreditMemoPaperActions memo={memo} />);
    await email();
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/settings?tab=email"));
  });

  it("an answer that never came does not claim either way", async () => {
    post.mockRejectedValue({ request: {}, message: "Network Error" });
    renderWithProviders(<CreditMemoPaperActions memo={memo} />);
    await email();
    expect(await screen.findByText("Email not confirmed")).toBeInTheDocument();
    expect(screen.queryByText("Credit memo emailed")).toBeNull();
  });

  it("Print fetches the memo's PDF and hands it to the printer", async () => {
    const blob = new Blob(["%PDF"]);
    get.mockResolvedValue({ data: blob });
    URL.createObjectURL = jest.fn(() => "blob:x");
    renderWithProviders(<CreditMemoPaperActions memo={memo} />);
    await userEvent.click(screen.getByRole("button", { name: "Print" }));
    await waitFor(() => expect(printPdfBlob).toHaveBeenCalledWith(blob));
    expect(get).toHaveBeenCalledWith("/credit-notes/cn-1/pdf", { responseType: "blob" });
  });

  it("PDF saves the file under the memo's number", async () => {
    const blob = new Blob(["%PDF"]);
    get.mockResolvedValue({ data: blob });
    renderWithProviders(<CreditMemoPaperActions memo={memo} />);
    await userEvent.click(screen.getByRole("button", { name: "PDF" }));
    await waitFor(() => expect(downloadCsvBlob).toHaveBeenCalledWith("CN-0001.pdf", blob));
  });

  it.each([
    ["Print", "Could not print the credit memo"],
    ["PDF", "Failed to generate PDF"],
  ])("%s failing says so", async (button, title) => {
    get.mockRejectedValue(refused(500, "X"));
    renderWithProviders(<CreditMemoPaperActions memo={memo} />);
    await userEvent.click(screen.getByRole("button", { name: button }));
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.queryByText(/RAW SERVER TEXT/)).toBeNull();
    expect(printPdfBlob).not.toHaveBeenCalled();
  });
});
