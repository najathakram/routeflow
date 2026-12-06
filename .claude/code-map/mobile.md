# Area: mobile (`apps/mobile`)

Expo 55 / RN 0.83, expo-router multi-role app (`(auth)`, `(customer)`, `(driver)`,
`(operator)`, `(tenant)`); mirrors web's API/DTOs/flows, UI-only differences; Socket.IO
real-time sync; offline queue for driver route completions.

**2026-09-03 (wave E / imp-10b):** `lib/api/*.ts` DTOs/enums the sweep found duplicated with web
now import from `@routeflow/types` instead of hand-typing (see [`packages`](packages.md)). Fixed
three real enum drifts this surfaced (L-072): `lib/api/vendor-bills.ts` `VendorBillStatus` had
`"FULL"` (not a real value) and omitted `OVERDUE` — call sites `app/(operator)/(tabs)/finance.tsx`,
`app/(operator)/vendor-bills/{index,[id]}.tsx`; `lib/api/purchase-orders.ts` `POStatus` had
`"PARTIALLY_RECEIVED"` where the schema says `PARTIAL` — this silently hid the Receive action on
`app/(operator)/purchase-orders/[id].tsx` once a PO went partial, and made the `status` list filter
in `useOpenPurchaseOrders` always return zero rows for that leg; `lib/api/buyer.ts`
`BuyerPromotion.type` omitted `"BUY_N_GET_M"` (masked by a compensating `as PromotionType` cast in
`lib/buyer-cart-logic.ts` `matchingBogoPromo`, now removed). Sibling-sweep find: both apps'
`EstimateStatus` carried a phantom `"EXPIRED"` — dead branch removed from `lib/estimates-logic.ts`.

- **`Dockerfile` + `railway.toml` (#712, B389)** — web-export runner is nginx (non-root,
  `nginx-unprivileged:alpine`); watchPatterns `apps/mobile/**` + `packages/**`.

> **2026-09-13 split** (`docs/code-map-split-land`): this file used to hold ALL of mobile's
> signature-level content (313,959 bytes — over 3x the 100,000-byte area cap; its own "Where to
> find" table alone was padded to 165,321 bytes before de-padding). The content below was moved
> verbatim into the part files under `mobile/` (see `_meta.json.notes` for the row-count proof).
> This file is now a table of contents only.

## Module index

| Part                                                   | Covers                                                                                             |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| [mobile/where-to-find.md](mobile/where-to-find.md)     | Where to find (this area) — need/symptom → file/symbol                                             |
| [mobile/app-shell-lib.md](mobile/app-shell-lib.md)     | App shell & lib                                                                                    |
| [mobile/screens-by-role.md](mobile/screens-by-role.md) | Screens by role (`app/`): `(auth)`, `(customer)`, `(driver)`, `(operator)`, `(tenant)`             |
| [mobile/tests-1.md](mobile/tests-1.md)                 | Tests (1/2): `__tests__/` intro + batches through 2026-08-25 recurring-routes/order-delivery split |
| [mobile/tests-2.md](mobile/tests-2.md)                 | Tests (2/2): batches from 2026-08-28 `developer_mode` narrowing through 2026-09-09 Train 1/2       |
| [mobile/landing-2026-09-29-early.md](mobile/landing-2026-09-29-early.md) | Landing 2026-09-29 early (mobile+web): price suffix, buyer bell seller switch, qty width, PO pack labels, applied credits |
| [mobile/landing-2026-09-29-midday.md](mobile/landing-2026-09-29-midday.md) | Landing 2026-09-29 midday (mobile): OTA runtime 1.2.0, ADD_ITEM retry drop (B795), shared PaymentMethod |
| [mobile/landing-2026-09-29-late.md](mobile/landing-2026-09-29-late.md) | Landing 2026-09-29 late (mobile): iOS scan-tray price modal sequencing (B901) |
| [mobile/landing-2026-10-12-r52.md](mobile/landing-2026-10-12-r52.md) | Landing 2026-10-12 Release 5.2 (mobile): settlement from server total, open-status helper, levy apart, paid-at-sale |
| [mobile/landing-2026-10-16-bk.md](mobile/landing-2026-10-16-bk.md) | Landing 2026-10-16 (mobile): buyer qty-split copy, fulfilment caps, stock-count batches |
| [mobile/landing-2026-10-16-bk2.md](mobile/landing-2026-10-16-bk2.md) | Landing 2026-10-16 (2nd, mobile): set-cost hint, mock codes |
| [mobile/landing-2026-10-17-units-v2-3.md](mobile/landing-2026-10-17-units-v2-3.md) | Landing 2026-10-17 units-v2-3 (mobile): S19b price layer + gate, product edit pack (SA-797) |
| [mobile/landing-2026-10-12-r51-r42.md](mobile/landing-2026-10-12-r51-r42.md) | Landing 2026-10-12 Release 5.1 + 4.2 (mobile): paused-seller Place Order block, POS mode merged (hand-over sheet, balances) |
| [mobile/landing-2026-10-12-macbook.md](mobile/landing-2026-10-12-macbook.md) | Landing 2026-10-12 MacBook lane (pushed): mobile POS mode, hand-over sheet, server-owned balance |
| [mobile/landing-2026-10-11-r4.md](mobile/landing-2026-10-11-r4.md) | Landing 2026-10-11 Release 4 (mobile): invoice revision marks, order-edit overpay refusal, overdue by balance |
| [mobile/landing-2026-10-11-r41.md](mobile/landing-2026-10-11-r41.md) | Landing 2026-10-11 Release 4.1 (mobile): open invoice set, server overdue flag, reminder error copy |
| [mobile/landing-2026-10-10-w22a2-w23.md](mobile/landing-2026-10-10-w22a2-w23.md) | Landing 2026-10-10 W23 (mobile): source sale on inline returns, standard refund tender picker, refusal copy |
| [mobile/landing-2026-10-09-w21b-w22a1.md](mobile/landing-2026-10-09-w21b-w22a1.md) | Landing 2026-10-09 W21b + W22a-1 (mobile): Store credit return pill, family cascade confirm, types mock |
| [mobile/landing-2026-10-08-w21a.md](mobile/landing-2026-10-08-w21a.md) | Landing 2026-10-08 W21a (mobile): credits-pending saved order (B1205), neutral scan prompt, oversell visibility |
| [mobile/landing-2026-10-06-w4-w10.md](mobile/landing-2026-10-06-w4-w10.md) | Landing 2026-10-06 (mobile): buyer submit key (B1094), types mock mirrors, B1117 gap |
| [mobile/landing-2026-10-01-w12-w27.md](mobile/landing-2026-10-01-w12-w27.md) | Landing 2026-10-01 (mobile): scan level by code, aim box + Hold to scan, credit-note edit UI, `defaultUnitValue` |
| [mobile/landing-2026-10-20-r5.md](mobile/landing-2026-10-20-r5.md) | Landing 2026-10-20 R5 (#3552, mobile): fixed stale-tax-state copy on the invoice edit screen |
| [mobile/landing-2026-10-21-w1.md](mobile/landing-2026-10-21-w1.md) | Landing 2026-10-21 window 1 (#3555): vendor bill refused void + move to supplier credit (row 667), submit key per draft |
| [mobile/landing-2026-10-21-w2-r5p2.md](mobile/landing-2026-10-21-w2-r5p2.md) | Landing 2026-10-21 R5 part 2 (#3558): tax percent input guard, tenant-rate hydration |
| [mobile/landing-2026-10-22-w4.md](mobile/landing-2026-10-22-w4.md) | Landing 2026-10-22 window 4: payment Idempotency-Key screens, filed-month unvoid note, x-client header, boxed split on edit |
| [mobile/landing-2026-10-24-w5.md](mobile/landing-2026-10-24-w5.md) | Landing 2026-10-24 window 5: record anyway, pricing pick gate, restriction override, complete at counter, email again, web shell W-830 |
| [mobile/landing-2026-11-21-w38.md](mobile/landing-2026-11-21-w38.md) | Window 38 (mobile): recurring-invoice already-billed copy, estimate VOID, completion email outcome, error-code mock |
| [mobile/landing-2026-10-25-w6.md](mobile/landing-2026-10-25-w6.md) | Landing 2026-10-25 window 6: no-longer-fits copy, confirmed-basis edit cap |
| [mobile/landing-2026-09-30-w9-w11.md](mobile/landing-2026-09-30-w9-w11.md) | Landing 2026-09-30 (mobile): PO receive stored pack (#2781), socket bulk invalidation pins, M3 sub-lines |
| [mobile/landing-2026-09-30-drift-c38f2b0.md](mobile/landing-2026-09-30-drift-c38f2b0.md) | Landing 2026-09-30 (earlier drift, mobile): applied-credit wording, credit createdAt, Google mismatch message |
| [mobile/landing-2026-09-28-late.md](mobile/landing-2026-09-28-late.md) | Landing 2026-09-28 late: buyer custom lines skipped (B889), useNewUi flag, one-unit-sold surfaces, return-only-bought guard |
| [mobile/catchup-2026-09-21.md](mobile/catchup-2026-09-21.md) | Catch-up 2026-09-21: `BlockedLinesModal`, `po-list-logic`, `selling-restricted` |
| [mobile/landing-2026-11-25-w47.md](mobile/landing-2026-11-25-w47.md) | Window 47: estimate screens on the moves table (Back to draft, Rev tag), dead skeleton and layout components removed |
| [mobile/landing-2026-11-25-w48.md](mobile/landing-2026-11-25-w48.md) | Window 48: resume only on a plan-gate 403, buyer quantity box and cart clamp, estimate box counts and stored order total, delivery steps note, draft save disabled |
| [mobile/landing-2026-11-26-w49.md](mobile/landing-2026-11-26-w49.md) | Window 49: edit-items and cart step by the box with Undo, box price labels, linked order from invoice and return |
| [mobile/landing-2026-11-27-w50.md](mobile/landing-2026-11-27-w50.md) | Window 50: Adjust stock single-flight, payment refusal words |
| [mobile/landing-2026-11-27-w51.md](mobile/landing-2026-11-27-w51.md) | Window 51: count screen replaces, adjustment key, staff invoice copy, payment terms |
| [mobile/landing-2026-11-28-w52.md](mobile/landing-2026-11-28-w52.md) | Window 52: plan-pick refusal copy, invoice-edit code in the types mock |
| [mobile/landing-2026-11-29-w54.md](mobile/landing-2026-11-29-w54.md) | Window 54: regulated refusal plan on the payment screen, types mock codes |
| [mobile/landing-2026-11-30-w55.md](mobile/landing-2026-11-30-w55.md) | Window 55: invoice category headings, customer due soon and terms, customer-scoped invoice list, product Sales card mirror |
| [mobile/landing-2026-12-02-w57.md](mobile/landing-2026-12-02-w57.md) | Window 57: amount owed strip on new order, credit-limit guard on invoice send, refusal copy for refunds, types mock codes |
| [mobile/landing-2026-12-05-w60.md](mobile/landing-2026-12-05-w60.md) | 2026-12-05: invoice list paid, overdue, sort and print (#4713), invoice totals on the shared formula (C-10), customer notes on a new invoice (C-5) |
