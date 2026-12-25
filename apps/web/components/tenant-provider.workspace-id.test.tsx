/** W-2916: a signed-in person's branding follows the signed-in business after an ID change. */
import * as React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { apiClient } from "@/lib/api-client";
import { adoptTokenPair } from "@/lib/auth";
import { OP_KEYS } from "@/lib/auth-keys";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { TenantProvider, useTenant } from "./tenant-provider";
import { DocumentLetterhead } from "./DocumentLetterhead";
import { TenantLogo } from "./TenantLogo";

let mockOperatorSurface = true;
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn() },
  isOperatorSurface: () => mockOperatorSurface,
}));
const get = apiClient.get as jest.Mock;
const post = apiClient.post as jest.Mock;

const token = (tenantSlug: string) =>
  `h.${btoa(JSON.stringify({ sub: "u1", tenantSlug, exp: Date.now() / 1000 + 600 }))}.s`;

const brand = (slug: string, businessName: string) => ({
  slug,
  businessName,
  logoUrl: `${slug}.png`,
  primaryColor: null,
});

let loadBrandingAgain: () => Promise<void>;

function Seen() {
  const { user } = useAuth();
  const { branding, refresh } = useTenant();
  loadBrandingAgain = refresh;
  return <p>{`${user?.tenantSlug} | ${branding?.businessName} | ${branding?.logoUrl}`}</p>;
}

/** The public read by the ID in the address. */
const publicReads = (known: Record<string, unknown>) =>
  jest.fn(async (url: string) => {
    const slug = url.split("/").at(-2) as string;
    return { ok: slug in known, status: slug in known ? 200 : 404, json: async () => known[slug] };
  });

const open = () =>
  render(
    <TenantProvider>
      <AuthProvider>
        <Seen />
      </AuthProvider>
    </TenantProvider>,
  );

beforeEach(() => {
  mockOperatorSurface = true;
  localStorage.setItem(OP_KEYS.accessToken, token("acme-2"));
  localStorage.setItem(OP_KEYS.refreshToken, "r1");
  get.mockReset().mockResolvedValue({ data: brand("acme", "Acme Co") });
  post.mockReset().mockResolvedValue({
    data: {
      accessToken: token("acme"),
      refreshToken: "r2",
      user: { id: "u1", tenantSlug: "acme" },
    },
  });
});

it.each([
  ["the old ID is answered", { "acme-2": brand("acme-2", "Other Co") }],
  ["the old ID is unanswered", {}],
])("shows its own business and refreshes once when %s", async (_when, known) => {
  const fetchMock = publicReads(known);
  global.fetch = fetchMock as never;
  open();
  expect(await screen.findByText("acme | Acme Co | acme.png")).toBeInTheDocument();
  expect(get).toHaveBeenCalledWith("/tenants/me/config/branding", { quietAuth: true });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
});

it("shows a changed logo or colour at once", async () => {
  get.mockResolvedValue({ data: brand("acme-2", "Acme Co") });
  open();
  await screen.findByText("acme-2 | Acme Co | acme-2.png");

  get.mockResolvedValue({ data: { ...brand("acme-2", "Acme Co"), logoUrl: "new.png" } });
  await act(() => loadBrandingAgain());

  expect(screen.getByText("acme-2 | Acme Co | new.png")).toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
});

it("does not try a second time when its one refresh failed, and never reads by the old ID", async () => {
  post.mockRejectedValue({ response: { status: 401 } });
  const fetchMock = publicReads({ "acme-2": brand("acme-2", "Other Co") });
  global.fetch = fetchMock as never;
  open();
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));

  get.mockRejectedValue({ response: { status: 401 } });
  await act(() => loadBrandingAgain());

  expect(screen.getByText("acme-2 | Acme Co | acme.png")).toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([
  ["a buyer page or the sign-in page", () => (mockOperatorSurface = false)],
  ["a signed-out visitor", () => localStorage.clear()],
])("reads by the ID in the address on %s", async (_who, setUp) => {
  setUp();
  document.cookie = "tenant-slug=acme-2";
  global.fetch = publicReads({ "acme-2": brand("acme-2", "Other Co") }) as never;
  open();
  expect(await screen.findByText(/\| Other Co \| acme-2\.png/)).toBeInTheDocument();
  expect(get).not.toHaveBeenCalled();
});

it("leaves an expired session to its one restore, then loads the header", async () => {
  localStorage.setItem(
    OP_KEYS.accessToken,
    `h.${btoa(JSON.stringify({ tenantSlug: "acme", exp: 1 }))}.s`,
  );
  let restore!: (v: unknown) => void;
  post.mockReturnValue(new Promise((r) => (restore = r)));
  open();
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(get).not.toHaveBeenCalled();

  await act(async () =>
    restore({
      data: {
        accessToken: token("acme"),
        refreshToken: "r2",
        user: { id: "u1", tenantSlug: "acme" },
      },
    }),
  );

  expect(await screen.findByText("acme | Acme Co | acme.png")).toBeInTheDocument();
  expect(get).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([
  ["answers this tab", () => Promise.resolve({ data: { accessToken: "late", user: {} } })],
  ["turns this tab's renewal away", () => Promise.reject({ response: { status: 401 } })],
])("keeps the business name after another tab renews and the server %s", async (_how, answer) => {
  localStorage.setItem(
    OP_KEYS.accessToken,
    `h.${btoa(JSON.stringify({ tenantSlug: "acme", exp: 1 }))}.s`,
  );
  get.mockResolvedValue({ data: brand("acme", "Acme Foods") });
  let serverAnswers!: () => void;
  post.mockReturnValue(new Promise<void>((r) => (serverAnswers = r)).then(answer));
  open();
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));

  // The other tab's renewal lands first.
  localStorage.setItem(OP_KEYS.accessToken, token("acme"));
  localStorage.setItem(OP_KEYS.refreshToken, "r2");
  await act(async () => serverAnswers());

  expect(await screen.findByText("acme | Acme Foods | acme.png")).toBeInTheDocument();
  expect(post).toHaveBeenCalledTimes(1);
});

// A computer clock far ahead: every new token already looks expired here.
const aheadToken = `h.${btoa(JSON.stringify({ tenantSlug: "acme", exp: 1 }))}.s`;
const aheadPair = {
  accessToken: aheadToken,
  refreshToken: "r2",
  user: { id: "u1", tenantSlug: "acme" },
};

it("keeps the business name on a computer whose clock runs fast", async () => {
  localStorage.setItem(OP_KEYS.accessToken, aheadToken);
  get.mockResolvedValue({ data: brand("acme", "Acme Foods") });
  post.mockResolvedValue({ data: aheadPair });
  open();
  expect(await screen.findByText("acme | Acme Foods | acme.png")).toBeInTheDocument();
  expect(post).toHaveBeenCalledTimes(1);
});

it("loads the business name at a sign-in on a computer whose clock runs fast", async () => {
  localStorage.clear();
  document.cookie = "tenant-slug=; max-age=0";
  get.mockResolvedValue({ data: brand("acme", "Acme Foods") });
  render(
    <TenantProvider>
      <TenantLogo showName />
    </TenantProvider>,
  );

  await act(async () => adoptTokenPair(aheadPair));

  expect(await screen.findByText("Acme Foods")).toBeInTheDocument();
});

it("names the signed-in business as the seller on a document", async () => {
  global.fetch = publicReads({ "acme-2": brand("acme-2", "Other Co") }) as never;
  render(
    <TenantProvider>
      <TenantLogo showName />
      <DocumentLetterhead />
    </TenantProvider>,
  );

  expect(await screen.findAllByText("Acme Co")).toHaveLength(2);
  expect(screen.queryByText("Other Co")).not.toBeInTheDocument();
});
