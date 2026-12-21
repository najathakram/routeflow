import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import type { Estimate, EstimateStatus } from "@/lib/api/estimates";
import EstimateDetailPage from "./page";

// W-2474: Email estimate sits beside Mark as sent on a draft, and on a sent estimate; never "Email again".
let mockEstimate: Estimate;
const make = (status: EstimateStatus): Estimate => ({
  id: "est-1",
  estimateNumber: "EST-0001",
  customerId: "cust-1",
  customer: { id: "cust-1", businessName: "Acme Foods", email: "a@acme.test" } as any,
  status,
  subtotal: 100,
  taxAmount: 8,
  total: 108,
  items: [{ id: "item-1", description: "Widget", qty: 1, unitPrice: 100, subtotal: 100 } as any],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
});

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "est-1" }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/lib/api/estimates", () => ({
  ...jest.requireActual("@/lib/api/estimates"),
  useEstimate: () => ({ data: mockEstimate, isLoading: false, isError: false }),
  useSendEstimate: () => ({ mutate: jest.fn(), isPending: false }),
  useAcceptEstimate: () => ({ mutate: jest.fn(), isPending: false }),
  useDeclineEstimate: () => ({ mutate: jest.fn(), isPending: false }),
  useConvertEstimateToInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useVoidEstimate: () => ({ mutate: jest.fn(), isPending: false }),
  useRevertEstimateToDraft: () => ({ mutate: jest.fn(), isPending: false }),
}));

const show = (status: EstimateStatus) => {
  mockEstimate = make(status);
  return renderWithProviders(<EstimateDetailPage />);
};
const email = () => screen.queryByRole("button", { name: "Email estimate" });

describe("EstimateDetailPage: Email estimate (W-2474)", () => {
  it("a DRAFT shows Email estimate beside Mark as sent", () => {
    show("DRAFT" as EstimateStatus);
    expect(email()).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark as sent" })).toBeInTheDocument();
  });

  it("a SENT estimate shows Email estimate and never Email again", () => {
    show("SENT" as EstimateStatus);
    expect(email()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /email again/i })).not.toBeInTheDocument();
  });

  it("an ACCEPTED estimate shows neither", () => {
    show("ACCEPTED" as EstimateStatus);
    expect(email()).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark as sent" })).not.toBeInTheDocument();
  });
});
