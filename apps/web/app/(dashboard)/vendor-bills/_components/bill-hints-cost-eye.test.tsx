import * as React from "react";
import { render, screen } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import { CasePackHint } from "./CasePackHint";
import { DuplicateBillBanner } from "./DuplicateBillBanner";

/** W-3689: the two lines on a bill that name an amount in a sentence follow the page's eye too. */
const banner = (
  <DuplicateBillBanner
    duplicate={
      { billId: "b1", billNumber: "BILL-000007", totalOwed: 86.25, resumable: true } as never
    }
    onCreateAnyway={() => {}}
  />
);
const hint = (
  <CasePackHint
    {...({
      row: { productId: "p1", qty: "1", unitCost: "17.4300" },
      products: [
        { id: "p1", name: "Acme Cola", averageCost: "17.43", unitsPerBox: 12, pricePerUnit: "24" },
      ],
    } as unknown as React.ComponentProps<typeof CasePackHint>)}
  />
);

it.each([
  ["the duplicate bill notice", banner, "86.25", /BILL-000007\./],
  ["the box cost question", hint, "17.43", /is the cost for 1 piece or for a box of 12\?/],
])("%s: no amount while hidden, the amount when shown", (_name, node, figure, words) => {
  const { container, unmount } = render(<CostPage>{node}</CostPage>);
  expect(container.textContent).toMatch(words);
  expect(container.innerHTML).not.toContain(figure);
  unmount();
  render(<CostPage start="shown">{node}</CostPage>);
  expect(screen.getByText(new RegExp(figure.replace(".", "\\.")))).toBeInTheDocument();
});
