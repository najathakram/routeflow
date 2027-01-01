import { fireEvent, render, screen } from "@testing-library/react";
import PlatformAdminLayout from "./layout";

const push = jest.fn();
jest.mock("next/navigation", () => ({
  usePathname: () => "/admin/tenants",
  useRouter: () => ({ push, replace: jest.fn() }),
}));

const claims = btoa(JSON.stringify({ role: "SUPER_ADMIN", exp: Date.now() / 1000 + 3600 }));

it("W-3695: signing out clears the stored session", async () => {
  localStorage.setItem("superAdminToken", `h.${claims}.s`);
  localStorage.setItem("superAdminRefreshToken", "r1");
  localStorage.setItem("superAdminRefreshToken:refused", "r1");
  render(<PlatformAdminLayout>page</PlatformAdminLayout>);
  fireEvent.click((await screen.findAllByRole("button", { name: /sign out|log ?out/i }))[0]!);
  expect(push).toHaveBeenCalledWith("/admin-login");
  expect(Object.keys(localStorage).filter((k) => k.startsWith("superAdmin"))).toEqual([]);
});
