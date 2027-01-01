import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import axios from "axios";
import AdminLoginPage from "./page";

const push = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
jest.mock("axios");
jest.mock("@/lib/in-shell", () => ({ isInShell: () => false }));

const post = axios.post as jest.Mock;

function openAt(search: string) {
  window.history.replaceState({}, "", `/admin-login${search}`);
  render(<AdminLoginPage />);
}
async function signIn() {
  fireEvent.change(screen.getByLabelText("Username"), { target: { value: "acme_super" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "not-a-real-pass" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(push).toHaveBeenCalled());
}

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  post.mockResolvedValue({
    data: { accessToken: "a", refreshToken: "r", user: { role: "SUPER_ADMIN" } },
  });
});

describe("admin sign-in: return path", () => {
  it("a first visit shows no session line and goes to the dashboard", async () => {
    openAt("");
    expect(screen.queryByText(/session ended/i)).toBeNull();
    await signIn();
    expect(push).toHaveBeenCalledWith("/admin/dashboard");
  });

  it("a returning visit says the session ended and goes back to that page after sign-in", async () => {
    openAt(`?next=${encodeURIComponent("/admin/tenants/t-1?tab=setup")}`);
    const line = await screen.findByRole("status");
    expect(line).toHaveTextContent("Your session ended. Sign in again to continue.");
    await signIn();
    expect(push).toHaveBeenCalledWith("/admin/tenants/t-1?tab=setup");
  });

  it.each([
    ["a protocol-relative URL", "//other.example/admin/x"],
    ["an absolute URL", "https://other.example/admin/x"],
    ["a backslash", "/admin/\\other.example"],
    ["an encoded double slash", "/admin/%2F%2Fother.example"],
    ["a path outside /admin/", "/login"],
  ])("%s goes to the dashboard and shows no session line", async (_n, next) => {
    openAt(`?next=${encodeURIComponent(next)}`);
    expect(screen.queryByText(/session ended/i)).toBeNull();
    await signIn();
    expect(push).toHaveBeenCalledWith("/admin/dashboard");
  });
});

describe("admin sign-in: label and placeholder contrast (W-2460)", () => {
  it("labels use the dark ink, not the old pale blue", () => {
    openAt("");
    for (const name of ["Username", "Password"]) {
      const label = screen.getByText(name, { selector: "label" });
      expect(label).toHaveClass("text-[#0f1b2d]");
      expect(label).not.toHaveClass("text-[#355c7e]");
    }
  });

  it("both inputs use the darker placeholder", () => {
    openAt("");
    for (const name of ["Username", "Password"]) {
      const input = screen.getByLabelText(name);
      expect(input).toHaveClass("placeholder:text-[#3b4f66]");
      expect(input).not.toHaveClass("placeholder:text-[#8fa3b6]");
    }
  });
});

describe("admin sign-in: what a failed one says (W-3695)", () => {
  const NO_ANSWER = "We couldn't reach the server. Check your connection and try again.";
  it.each([
    ["no network", Object.assign(new Error("Network Error"), { request: {} }), NO_ANSWER],
    ["502", { response: { status: 502, data: "<html>Bad gateway</html>" } }, NO_ANSWER],
    ["401", { response: { status: 401 } }, "Invalid username or password."],
    ["403", { response: { status: 403, data: { message: "Verify first." } } }, "Verify first."],
  ])("%s", async (_n, err, shown) => {
    post.mockRejectedValueOnce(err);
    openAt("");
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "acme_super" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });
});
