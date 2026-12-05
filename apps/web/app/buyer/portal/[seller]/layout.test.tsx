import * as React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { BUYER_KEYS } from "@/lib/auth-keys";
import type { BuyerSeller } from "@/lib/buyer-auth";

const replace = jest.fn();
let slugParam = "acme";

jest.mock("next/navigation", () => ({
  useParams: () => ({ seller: slugParam }),
  useRouter: () => ({ push: jest.fn(), replace }),
}));

// Session helpers are stubbed so the provider takes the stored-session branch; the
// active-seller storage helpers stay real so the stored copy can be read back.
jest.mock("@/lib/buyer-auth", () => ({
  ...jest.requireActual("@/lib/buyer-auth"),
  getStoredBuyer: () => ({ id: "b1", email: "buyer@example.com", name: "Buyer One" }),
  getBuyerAccessToken: () => "buyer-access-token",
  getBuyerSellers: jest.fn(),
}));

import { getBuyerSellers } from "@/lib/buyer-auth";
import { BuyerAuthProvider } from "@/lib/buyer-auth-context";
import SellerLayout from "./layout";

function makeSeller(slug: string, linkStatus = "ACTIVE"): BuyerSeller {
  return {
    linkId: `link-${slug}`,
    linkStatus,
    tenant: { id: `t-${slug}`, slug, name: slug, logoKey: null, primaryColor: null },
    customer: { id: `c-${slug}`, businessName: `${slug} customer`, email: null },
  };
}

function storedSlug(): string | null {
  const raw = localStorage.getItem(BUYER_KEYS.activeSeller);
  return raw ? (JSON.parse(raw) as BuyerSeller).tenant.slug : null;
}

const mounted: Array<string | null> = [];
const querySeller: Array<string | null> = [];

// Stands in for any seller page: records the stored active seller at mount and at the
// moment its query runs (the source of the request's X-Tenant-Slug).
function Child() {
  React.useEffect(() => {
    mounted.push(storedSlug());
  }, []);
  useQuery({
    queryKey: ["buyer", "probe"],
    queryFn: async () => {
      querySeller.push(storedSlug());
      return { ok: true };
    },
  });
  return <div data-testid="child">child</div>;
}

let queryClient: QueryClient;

function renderLayout() {
  return render(
    <QueryClientProvider client={queryClient}>
      <BuyerAuthProvider>
        <SellerLayout>
          <Child />
        </SellerLayout>
      </BuyerAuthProvider>
    </QueryClientProvider>,
  );
}

describe("[seller] layout", () => {
  const acme = makeSeller("acme");
  const north = makeSeller("acme-north");
  let deferred: { resolve: (list: BuyerSeller[]) => void };

  function holdSellers() {
    (getBuyerSellers as jest.Mock).mockReturnValue(
      new Promise<BuyerSeller[]>((resolve) => {
        deferred = { resolve };
      }),
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    mounted.length = 0;
    querySeller.length = 0;
    slugParam = "acme";
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("R11-3: with no active seller, shows the spinner, activates the listed seller, then renders children", async () => {
    holdSellers();
    renderLayout();

    await waitFor(() => expect(screen.getByTestId("seller-route-spinner")).toBeInTheDocument(), {
      timeout: 15_000,
    });
    expect(screen.queryByTestId("child")).not.toBeInTheDocument();
    expect(storedSlug()).toBeNull();

    await act(async () => {
      deferred.resolve([acme]);
    });

    await waitFor(() => expect(screen.getByTestId("child")).toBeInTheDocument());
    expect(screen.queryByTestId("seller-route-spinner")).not.toBeInTheDocument();
    expect(storedSlug()).toBe("acme");
    expect(mounted).toEqual(["acme"]);
    expect(replace).not.toHaveBeenCalled();
  });

  it("R11-4: with another seller active, switches to the URL seller and drops cached buyer queries", async () => {
    localStorage.setItem(BUYER_KEYS.activeSeller, JSON.stringify(north));
    queryClient.setQueryData(["buyer", "dashboard"], { seller: "north" });
    holdSellers();
    renderLayout();

    await waitFor(() => expect(screen.getByTestId("seller-route-spinner")).toBeInTheDocument(), {
      timeout: 15_000,
    });
    expect(queryClient.getQueryData(["buyer", "dashboard"])).toEqual({ seller: "north" });

    await act(async () => {
      deferred.resolve([north, acme]);
    });

    await waitFor(() => expect(screen.getByTestId("child")).toBeInTheDocument());
    expect(storedSlug()).toBe("acme");
    expect(queryClient.getQueryData(["buyer", "dashboard"])).toBeUndefined();
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown slug", [makeSeller("acme")]],
    ["a link awaiting approval", [makeSeller("acme-other", "PENDING_SELLER_APPROVAL")]],
  ])("R11-5: %s goes to the sellers list and never renders children", async (_label, list) => {
    slugParam = "acme-other";
    (getBuyerSellers as jest.Mock).mockResolvedValue(list);
    renderLayout();

    await waitFor(
      () => expect(replace).toHaveBeenCalledWith("/buyer/portal?notice=seller-not-linked"),
      {
        timeout: 15_000,
      },
    );
    expect(replace).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("child")).not.toBeInTheDocument();
    expect(mounted).toEqual([]);
    expect(storedSlug()).toBeNull();
  });

  it("R11-5: a failed list fetch goes to the sellers list", async () => {
    (getBuyerSellers as jest.Mock).mockRejectedValue(new Error("network down"));
    renderLayout();

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/buyer/portal"), {
      timeout: 15_000,
    });
    expect(screen.queryByTestId("child")).not.toBeInTheDocument();
  });

  it("the waiting spinner does not use a full-screen wrapper", async () => {
    holdSellers();
    renderLayout();
    const spinner = await screen.findByTestId("seller-route-spinner", undefined, {
      timeout: 15_000,
    });
    expect(spinner.className).not.toContain("min-h-screen");
    expect(spinner.className).toContain("py-16");
  });

  it("R11-6: a child that fires a query on mount never mounts before the stored seller equals the URL slug", async () => {
    localStorage.setItem(BUYER_KEYS.activeSeller, JSON.stringify(north));
    holdSellers();
    renderLayout();

    await waitFor(() => expect(screen.getByTestId("seller-route-spinner")).toBeInTheDocument(), {
      timeout: 15_000,
    });
    // The list is still pending: the other seller is stored, so nothing may mount or fetch.
    expect(mounted).toEqual([]);
    expect(querySeller).toEqual([]);

    await act(async () => {
      deferred.resolve([north, acme]);
    });

    await waitFor(() => expect(querySeller.length).toBeGreaterThan(0));
    expect(mounted).toEqual(["acme"]);
    expect(querySeller.every((slug) => slug === "acme")).toBe(true);
  });

  it("renders children at once when the stored seller already matches the URL", async () => {
    localStorage.setItem(BUYER_KEYS.activeSeller, JSON.stringify(acme));
    holdSellers();
    renderLayout();

    await waitFor(() => expect(screen.getByTestId("child")).toBeInTheDocument(), {
      timeout: 15_000,
    });
    expect(screen.queryByTestId("seller-route-spinner")).not.toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });
});
