import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import SettingsPage from "./page";

// W-2916: the Workspace ID shown is the signed-in business's current one, also while the session still carries the old.

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "TENANT_ADMIN", tenantSlug: "acme-2" } }),
}));
jest.mock("@/components/tenant-provider", () => ({
  useTenant: () => ({ slug: "acme-2", branding: { slug: "acme" }, refresh: jest.fn() }),
}));
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("tab=profile"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

it("shows the business's current Workspace ID", async () => {
  renderWithProviders(<SettingsPage />);

  expect(await screen.findByText("acme")).toBeInTheDocument();
  expect(screen.queryByText("acme-2")).not.toBeInTheDocument();
});
