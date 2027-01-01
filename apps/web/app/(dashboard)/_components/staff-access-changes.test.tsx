import * as React from "react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { STAFF_ACCESS_COPY, StaffAccessProvider, useStaffAccess } from "@/lib/staff-access";
import { MY_PERMISSIONS_KEY, useDeniedGroups } from "@/lib/api/my-permissions";
import { useInvoice } from "@/lib/api/invoices";
import { apiClient } from "@/lib/api-client";
import { RouteGuard } from "./gates/RouteGuard";

/**
 * W-3531 C1 (R-4971, R-4972): the read of a person's access, over time. Every answer takes some ms, because an instant
 * one hides a page that is taken down and put back; the client keeps an answer fresh for 30 s and retries as the app does
 * (never a 403, anything else once).
 */

const ID = "11111111-1111-4111-8111-111111111111";
let mockPath = "/finance";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  usePathname: () => mockPath,
  useSearchParams: () => new URLSearchParams(),
}));
const mockUser = { id: "u1", role: "OPERATOR" };
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockUser }),
  useOptionalAuth: () => ({ user: mockUser }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn() } }));
const get = apiClient.get as jest.Mock;

const refusal = (status: number, code?: string) =>
  Object.assign(new Error("refused"), { response: { status, data: { code } } });
type Answer = object | Error;
const EVERYTHING = { groups: [], access: "EVERYTHING" };
const LIMITED = { groups: [], access: "INVOICES_ONLY" };

/** The answers of GET /users/me/permissions in turn (the last one repeats), and the one for the invoice. */
function answers(perms: Answer[], invoice: () => Answer = () => ({})) {
  const left = [...perms];
  get.mockImplementation(
    (url: string) =>
      new Promise((resolve, reject) =>
        setTimeout(() => {
          const isPerms = url === "/users/me/permissions";
          const other = url === `/invoices/${ID}` ? invoice() : {};
          const a = !isPerms ? other : left.length > 1 ? left.shift()! : left[0];
          if (a instanceof Error) reject(a);
          else resolve({ data: a });
        }, 5),
      ),
  );
}
const reads = () => get.mock.calls.filter(([url]) => url === "/users/me/permissions").length;
const settle = (ms = 150) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

let mounts = 0;
/** A page with typed text, a control that reads the rights, and a read the server may close. */
function Page() {
  React.useEffect(() => void (mounts += 1), []);
  useDeniedGroups();
  useInvoice(ID);
  return (
    <>
      <p>{useStaffAccess().limited ? "his page" : "the page"}</p>
      {useStaffAccess().pricesOpen && <p>prices open</p>}
      <input aria-label="Notes" />
    </>
  );
}
function open(path = "/finance") {
  mockPath = path;
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000, // app/providers.tsx
        retryDelay: 5,
        retry: (n, err) =>
          (err as { response?: { status?: number } }).response?.status !== 403 && n < 1,
      },
    },
  });
  return renderWithProviders(
    <StaffAccessProvider pending={<p>waiting</p>}>
      <RouteGuard>
        <Page />
      </RouteGuard>
    </StaffAccessProvider>,
    { queryClient },
  );
}
beforeEach(() => {
  jest.clearAllMocks();
  mounts = 0;
});

describe("the wait ends once, at the first answer or the first failure", () => {
  it("a 403 (a suspended business): one mount and no loop", async () => {
    answers([refusal(403)]);
    open();
    expect(await screen.findByText("the page")).toBeInTheDocument();
    await settle(300);
    expect(mounts).toBe(1);
    expect(reads()).toBeLessThanOrEqual(2);
  });

  it.each([
    ["answers", EVERYTHING],
    ["fails again", refusal(500)],
  ])("a read that failed and later %s keeps the page and the typed text", async (_n, later) => {
    answers([refusal(500), refusal(500), later as Answer]);
    const { queryClient } = open();
    fireEvent.change(await screen.findByLabelText("Notes"), { target: { value: "ring twice" } });
    await settle();
    await act(() => queryClient.invalidateQueries({ queryKey: MY_PERMISSIONS_KEY }));
    await settle();
    expect(screen.getByLabelText("Notes")).toHaveValue("ring twice");
    expect(mounts).toBe(1);
  });

  it("a read that never answers: the page opens after five seconds", async () => {
    jest.useFakeTimers();
    try {
      get.mockImplementation(() => new Promise(() => undefined));
      open();
      act(() => void jest.advanceTimersByTime(4_900));
      expect(screen.getByText("waiting")).toBeInTheDocument();
      act(() => void jest.advanceTimersByTime(200));
      expect(screen.getByText("the page")).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("an open page stays as it is when his access becomes known or changes", () => {
  const typed = async () =>
    fireEvent.change(await screen.findByLabelText("Notes"), { target: { value: "ring twice" } });
  const kept = async () => {
    expect(await screen.findByText("his page")).toBeInTheDocument();
    expect(screen.getByLabelText("Notes")).toHaveValue("ring twice");
    expect(mounts).toBe(1);
  };

  it("two failed reads, then the connection is back", async () => {
    answers([refusal(500), refusal(500), LIMITED]);
    const { queryClient } = open("/customers");
    await typed();
    await settle();
    await act(() => queryClient.invalidateQueries({ queryKey: MY_PERMISSIONS_KEY }));
    await kept();
  });

  it.each([
    ["a list or a form", "/customers"],
    ["his own draft", `/invoices/${ID}/edit`],
  ])("the admin limits him while he types: %s", async (_name, path) => {
    let limited = false;
    // only a limited person's answer says whose draft it is
    answers([EVERYTHING, LIMITED], () => ({
      id: ID,
      status: "DRAFT",
      ...(limited && { editableByMe: true }),
    }));
    const { queryClient } = open(path);
    await typed();
    await settle(); // the draft has been read, and stays fresh for 30 s
    limited = true;
    await act(() => queryClient.invalidateQueries({ queryKey: MY_PERMISSIONS_KEY }));
    await kept();
    await settle();
    await kept();
  });

  it.each([
    ["someone else's draft closes once the server has said so", { editableByMe: false }, false],
    ["a draft finished meanwhile closes", { status: "SENT", editableByMe: true }, false],
    ["a re-read that fails keeps his page", refusal(500), true],
    ["a re-read that doesn't say whose it is keeps his page and asks once", {}, true],
  ])("read just before he is limited: %s", async (_name, reread, stays) => {
    let limited = false;
    const draft = { id: ID, status: "DRAFT" };
    answers([EVERYTHING, LIMITED], () =>
      !limited ? draft : reread instanceof Error ? reread : { ...draft, ...reread },
    );
    const { queryClient } = open(`/invoices/${ID}/edit`);
    await typed();
    await settle();
    limited = true;
    get.mockClear();
    await act(() => queryClient.invalidateQueries({ queryKey: MY_PERMISSIONS_KEY }));
    await settle();
    if (stays) await kept();
    else expect(await screen.findByText(STAFF_ACCESS_COPY.closedPage)).toBeInTheDocument();
    const asked = get.mock.calls.filter(([url]) => url === `/invoices/${ID}`).length;
    expect(asked).toBe(reread instanceof Error ? 2 : 1); // a failed read is tried once more
  });

  it("a first answer after seven seconds", async () => {
    jest.useFakeTimers();
    try {
      get.mockImplementation((url: string) =>
        url === "/users/me/permissions"
          ? new Promise((r) => setTimeout(() => r({ data: LIMITED }), 7_000))
          : Promise.resolve({ data: {} }),
      );
      open("/customers");
      await act(() => jest.advanceTimersByTimeAsync(5_100));
      fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "ring twice" } });
      await act(() => jest.advanceTimersByTimeAsync(2_500));
    } finally {
      jest.useRealTimers();
    }
    await kept();
  });
});

describe("an open tab learns of a change", () => {
  const closed = () => refusal(403, "ACCESS_NOT_INCLUDED");

  it("the admin limits them: the next closed read shows the quiet page, and it settles", async () => {
    answers([EVERYTHING, LIMITED], closed);
    open();
    expect(await screen.findByText(STAFF_ACCESS_COPY.closedPage)).toBeInTheDocument();
    expect(screen.getAllByText(STAFF_ACCESS_COPY.changed)).not.toHaveLength(0);
    await settle(300);
    expect(reads()).toBe(3); // the first, the one the refusal asked for, the closed page's own
  });

  it("the first read had failed: the next closed read shows the quiet page", async () => {
    let refuse = false;
    answers([refusal(500), refusal(500), LIMITED], () => (refuse ? closed() : { id: ID }));
    const { queryClient } = open();
    expect(await screen.findByText("the page")).toBeInTheDocument();
    await settle();
    refuse = true;
    await act(() => queryClient.invalidateQueries({ queryKey: ["invoices"] }));
    expect(await screen.findByText(STAFF_ACCESS_COPY.closedPage)).toBeInTheDocument();
    expect(screen.queryByText(STAFF_ACCESS_COPY.changed)).toBeNull(); // nothing to compare with
  });

  it.each(["ACCESS_NOT_INCLUDED", "ACCESS_FIELD_NOT_INCLUDED"])(
    "a refusal with %s asks for the rights again",
    async (code) => {
      answers([EVERYTHING, LIMITED], () => refusal(403, code));
      open("/customers");
      expect(await screen.findByText("his page")).toBeInTheDocument();
    },
  );

  it("the price switch goes on in an open tab: a refused price asks again, and the page is told", async () => {
    const priced = { ...LIMITED, priceEditAllowed: true };
    answers([LIMITED, priced], () => refusal(403, "PRICE_EDIT_NOT_PERMITTED"));
    open("/customers");
    expect(await screen.findByText("prices open")).toBeInTheDocument();
    expect(await screen.findAllByText(STAFF_ACCESS_COPY.changed)).not.toHaveLength(0);
    await settle(300);
    expect(get.mock.calls.filter(([u]) => u === `/invoices/${ID}`)).toHaveLength(1);
  });

  it("payments are added: the open invoice is read again, for its amounts", async () => {
    const amounts = { groups: [], access: "INVOICES_AND_PAYMENTS" };
    answers([LIMITED, amounts], () => ({ id: ID }));
    const { queryClient } = open("/customers");
    const invoiceReads = () => get.mock.calls.filter(([u]) => u === `/invoices/${ID}`).length;
    expect(await screen.findByText("his page")).toBeInTheDocument();
    await settle();
    expect(invoiceReads()).toBe(1);
    await act(() => queryClient.invalidateQueries({ queryKey: MY_PERMISSIONS_KEY }));
    await settle();
    expect(invoiceReads()).toBe(2);
  });

  it("the admin gives it back: a closed page asks once more and opens", async () => {
    answers([LIMITED, EVERYTHING]);
    open();
    expect(await screen.findByText("the page")).toBeInTheDocument();
    expect(await screen.findAllByText(STAFF_ACCESS_COPY.changed)).not.toHaveLength(0);
  });

  it("still limited: the closed page asks once, not again and again", async () => {
    answers([LIMITED]);
    open();
    expect(await screen.findByText(STAFF_ACCESS_COPY.closedPage)).toBeInTheDocument();
    await settle(300);
    expect(reads()).toBe(2);
    expect(screen.queryByText(STAFF_ACCESS_COPY.changed)).toBeNull();
  });
});

it("the closed page has a heading and is announced", async () => {
  answers([LIMITED]);
  open();
  const heading = await screen.findByRole("heading", { name: STAFF_ACCESS_COPY.closedPage });
  expect(screen.getByRole("alert")).toContainElement(heading);
  expect(screen.getByRole("alert")).toHaveTextContent("Ask your admin if you need it.");
});

it("own draft whose read failed: says so, and Try again opens it", async () => {
  let up = false;
  answers([LIMITED], () => (up ? { id: ID, status: "DRAFT", editableByMe: true } : refusal(500)));
  open(`/invoices/${ID}/edit`);
  const again = await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByText(STAFF_ACCESS_COPY.closedPage)).toBeNull();
  up = true;
  await userEvent.click(again);
  await waitFor(() => expect(screen.getByText("his page")).toBeInTheDocument());
});

it("a deleted draft is not found", async () => {
  answers([LIMITED], () => refusal(404));
  open(`/invoices/${ID}/edit`);
  expect(await screen.findByText("Invoice not found.")).toBeInTheDocument();
  expect(screen.queryByText(STAFF_ACCESS_COPY.closedPage)).toBeNull();
});
