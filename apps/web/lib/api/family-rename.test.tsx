import * as React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@routeflow/ui/web";
import type { FamilyRenameDto } from "@routeflow/types";
import { rateLimit } from "./family-rename";
import { useUpdateProduct } from "./products";

const mockPost = jest.fn();
const mockPatch = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: {
    post: (...a: unknown[]) => mockPost(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
  },
}));

let save: ReturnType<typeof useUpdateProduct>["mutateAsync"];
function Page() {
  save = useUpdateProduct().mutateAsync;
  return null;
}
const renamed = async (familyRename?: FamilyRenameDto) => {
  mockPatch.mockResolvedValue({ data: { id: "fam", familyRename } });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <Page />
      </ToastProvider>
    </QueryClientProvider>,
  );
  await act(async () => void (await save({ id: "fam", name: "Acme Bar 20K" })));
};
const kept = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `k${i}`, name: `Acme Own ${i}` }));

describe("the note after a family's rename (W-3743)", () => {
  beforeEach(() => jest.resetAllMocks());

  it("says how many names changed, lists what stayed, and Undo runs to the end", async () => {
    mockPost
      .mockResolvedValueOnce({ data: { kept: [], next: "p200" } })
      .mockResolvedValueOnce({ data: { kept: [], next: null } });
    await renamed({ linkId: "L1", changed: 12, kept: kept(2) });
    expect(screen.getByText("12 flavor names changed too")).toBeInTheDocument();
    expect(screen.getByText("2 stayed as they were: Acme Own 0, Acme Own 1.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("The old names are back")).toBeInTheDocument();
    expect(mockPost.mock.calls).toEqual([
      ["/products/family-links/undo", { linkId: "L1" }],
      ["/products/family-links/undo", { linkId: "L1", after: "p200" }],
    ]);
  });

  it("Undo names what a person changed since", async () => {
    mockPost.mockResolvedValue({
      data: { kept: [{ id: "a", name: "Acme Mint Special", reason: "raw" }], next: null },
    });
    await renamed({ linkId: "L1", changed: 1, kept: [] });
    expect(screen.getByText("1 flavor name changed too")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("1 name stayed")).toBeInTheDocument();
    expect(screen.getByText(/Acme Mint Special\./)).toBeInTheDocument();
  });

  it("a failed Undo says so and can be tried again", async () => {
    mockPost
      .mockRejectedValueOnce({ response: { status: 500, data: {} } })
      .mockResolvedValueOnce({ data: { kept: [], next: null } });
    await renamed({ linkId: "L1", changed: 3, kept: [] });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("The old names are back")).toBeInTheDocument());
  });

  it("Undo waits out the server's rate limit", async () => {
    rateLimit.waitMs = 0;
    mockPost
      .mockRejectedValueOnce({ response: { status: 429 } })
      .mockResolvedValueOnce({ data: { kept: [], next: null } });
    await renamed({ linkId: "L1", changed: 3, kept: [] });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("The old names are back")).toBeInTheDocument();
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it("nothing changed: the first 5 that stayed, no Undo", async () => {
    await renamed({ linkId: null, changed: 0, kept: kept(7) });
    expect(screen.getByText("7 flavor names stayed as they were")).toBeInTheDocument();
    expect(screen.getByText(/Acme Own 4, and 2 more on the family's page\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("any other save shows no note", async () => {
    await renamed();
    expect(screen.queryByText(/flavor name/)).toBeNull();
  });
});
