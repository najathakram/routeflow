import { API_ERROR_CODES } from "@routeflow/types";
import { handleMutationError } from "./mutation-error-toast";

/**
 * W-1942 item 2: which failures reach the app-wide toast when a mutation OWNS its errors (`meta.localErrorToast: true`) and
 * its page toasts each one itself. The handler has no 401 branch (api-client's response interceptor refreshes the token or
 * redirects), and a plan gate is only worded after the local check, so both are quiet for an owning mutation. The READ_ONLY
 * 403 is the one branch that runs BEFORE the local check on purpose (it refreshes the subscription and carries the "Choose a
 * plan" / Pay now action; the pinned test in mutation-error-toast.test.ts says an opted-out mutation still gets the line),
 * so it is the ONE failure where the app-wide toast and the page's own toast both show.
 */
const owns = { meta: { localErrorToast: true } };
const err = (status: number, data: Record<string, unknown> = {}) => ({
  message: "Request failed",
  response: { status, data },
});
const setup = () => ({ toast: jest.fn(), router: { push: jest.fn() } });

describe("an owning mutation: which failures still reach the app-wide toast (W-1942)", () => {
  it("a 401 shows no app-wide toast and no redirect from this handler (api-client owns the redirect)", () => {
    const { toast, router } = setup();
    handleMutationError(err(401, { message: "Unauthorized" }), owns, toast, router);
    expect(toast).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("a plan gate shows no app-wide toast: the page's own is the only one", () => {
    const { toast, router } = setup();
    handleMutationError(err(403, { code: API_ERROR_CODES.ADDON_GATE }), owns, toast, router);
    expect(toast).not.toHaveBeenCalled();
  });

  it("a READ_ONLY 403 DOES show the app-wide line (once) even though the mutation owns its errors", () => {
    const { toast, router } = setup();
    handleMutationError(err(403, { code: API_ERROR_CODES.READ_ONLY }), owns, toast, router);
    expect(toast).toHaveBeenCalledTimes(1); // so a page that also toasts every failure shows TWO for this one status
  });
});
