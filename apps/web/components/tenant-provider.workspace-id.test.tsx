/** W-2916: a session whose Workspace ID was changed picks the new one up by itself, with one refresh at most. */
import * as React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { apiClient } from "@/lib/api-client";
import { OP_KEYS } from "@/lib/auth-keys";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { TenantProvider, useTenant } from "./tenant-provider";

jest.mock("@/lib/api-client", () => ({
  apiClient: { post: jest.fn() },
  isOperatorSurface: () => true,
}));
const post = apiClient.post as jest.Mock;

const token = (tenantSlug: string) =>
  `h.${btoa(JSON.stringify({ sub: "u1", tenantSlug, exp: Date.now() / 1000 + 600 }))}.s`;

function Seen() {
  const { user } = useAuth();
  const { branding } = useTenant();
  return <p>{`${user?.tenantSlug} | ${branding?.businessName} | ${branding?.logoUrl}`}</p>;
}

const answers = (known: Record<string, unknown>) =>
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
  localStorage.setItem(OP_KEYS.accessToken, token("acme-2"));
  localStorage.setItem(OP_KEYS.refreshToken, "r1");
  post.mockReset().mockResolvedValue({
    data: {
      accessToken: token("acme"),
      refreshToken: "r2",
      user: { id: "u1", tenantSlug: "acme" },
    },
  });
});

it("refreshes once on a 404 for its own ID, then shows the new ID, name and logo", async () => {
  global.fetch = answers({
    acme: { slug: "acme", businessName: "Acme Co", logoUrl: "logo.png", primaryColor: null },
  }) as never;
  open();
  expect(await screen.findByText("acme | Acme Co | logo.png")).toBeInTheDocument();
  expect(post).toHaveBeenCalledTimes(1);
});

it("does not refresh again when the new ID answers 404 too", async () => {
  const fetchMock = answers({});
  global.fetch = fetchMock as never;
  open();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  expect(await screen.findByText("acme | undefined | undefined")).toBeInTheDocument();
  expect(post).toHaveBeenCalledTimes(1);
});
