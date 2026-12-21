# Area: web (`apps/web`)

Next.js 14 App Router operator/buyer dashboard with multi-tenant Radix + Tailwind UI; the
**golden reference** for API flows and DTOs; dev on `:3001`.

> **2026-09-13 split** (`docs/code-map-split-land`): this file used to hold ALL of web's
> signature-level content (311,043 bytes — over 3x the 100,000-byte area cap). The content
> below was moved verbatim into the part files under `web/` (see `_meta.json.notes` for the
> row-count proof). This file is now a table of contents only.

## Module index

| Part                                                 | Covers                                                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [web/where-to-find.md](web/where-to-find.md)         | Where to find (this area) — need/symptom → file/symbol                                                 |
| [web/app-shell-lib.md](web/app-shell-lib.md)         | App shell & lib                                                                                        |
| [web/routes-1.md](web/routes-1.md)                   | Routes (1/3): `(auth)/`, `(dashboard)/`                                                                |
| [web/routes-2.md](web/routes-2.md)                   | Routes (2/3): `(dashboard)/` continued + the 2026-08-25 customer-feedback / sale-integrity WP5 batches |
| [web/routes-3.md](web/routes-3.md)                   | Routes (3/3): `(platform-admin)/`, `buyer/`, `(marketing)/`, top-level                                 |
| [web/unit-tests.md](web/unit-tests.md)               | Unit tests (Jest + RTL, wave D)                                                                        |
| [web/e2e-tests.md](web/e2e-tests.md)                 | E2E tests (`apps/web/e2e/`)                                                                            |
| [web/components-shared.md](web/components-shared.md) | Components & shared                                                                                    |
| [web/api-hooks.md](web/api-hooks.md)                 | API hooks (`lib/api/`)                                                                                 |
| [web/catchup-2026-09-21.md](web/catchup-2026-09-21.md) | Catch-up 2026-09-21: restrictions UI, product labels, PO tab, scan-to-order, credit-limit guard, config snapshots tab |
| [web/landing-2026-10-12-r52-tail.md](web/landing-2026-10-12-r52-tail.md) | Landing 2026-10-12 R5.2 tail: super-admin automatic-locks card and reason input |
| [web/landing-2026-10-16-bk.md](web/landing-2026-10-16-bk.md) | Landing 2026-10-16: buyer cart line, product detail Batch A, portal-hide admin, serial scan queue |
| [web/landing-2026-10-16-bk2.md](web/landing-2026-10-16-bk2.md) | Landing 2026-10-16 (2nd): product price grid, credit-limit box, payment-due banner |
| [web/landing-2026-10-17-bk3.md](web/landing-2026-10-17-bk3.md) | Landing 2026-10-17 (3rd): product page saves the bare variant name, coded toast copy |
| [web/landing-2026-10-18-fixes-4.md](web/landing-2026-10-18-fixes-4.md) | Landing 2026-10-18 fixes-4: K11 jump strip and customer view, product page, New product piece price, password policy |
| [web/landing-2026-10-18-k11-money1.md](web/landing-2026-10-18-k11-money1.md) | Landing 2026-10-18 k11-money1: one floating price editor, price figures, limit=0 removal, price history chips |
| [web/landing-2026-10-20-bo-train-g1.md](web/landing-2026-10-20-bo-train-g1.md) | Landing 2026-10-20 bo-train/G1 (#3551): Capabilities card, activation add-on checklist, till permissions, SendInvoiceModal |
| [web/landing-2026-10-20-r5.md](web/landing-2026-10-20-r5.md) | Landing 2026-10-20 R5 (#3552): vendor-bill move-to-credit modal, coded bill toast copy, header-only edit |
| [web/landing-2026-10-21-w1.md](web/landing-2026-10-21-w1.md) | Landing 2026-10-21 window 1 (#3555): order draft autosave + resume, submit key per draft, sign-out guard |
| [web/landing-2026-10-21-w2-r5p2.md](web/landing-2026-10-21-w2-r5p2.md) | Landing 2026-10-21 R5 part 2 (#3558): held-override tab, scan Enter, buyer cache clear |
| [web/landing-2026-10-21-w3.md](web/landing-2026-10-21-w3.md) | Landing 2026-10-21 window 3 (#3560, #3561, #3564, #3565, #3566): ACH return copy, R3 product page, sold-unit edit, day-close draft |
| [web/landing-2026-10-24-w5.md](web/landing-2026-10-24-w5.md) | Landing 2026-10-24 window 5: restriction warn+override, till buyer/check/complete, pricing gate fails closed, record anyway, account strip, buyer cart |
| [web/landing-2026-10-25-w6.md](web/landing-2026-10-25-w6.md) | Landing 2026-10-25 window 6: confirmed-basis payments, W-785 text sweep (sentence case, statusLabel) |
| [web/landing-2026-10-25-train2.md](web/landing-2026-10-25-train2.md) | Landing 2026-10-25 train 2: `useOnTenantToday`, tenant-day dates at 7 sites (SA-964 §4), browser-clock pin, product-conflict toast copy |
| [web/landing-2026-10-26-train4c.md](web/landing-2026-10-26-train4c.md) | Landing 2026-10-26 train 4c: dvh app shells (364), restriction copy names the business reason (W-806) |
| [web/landing-2026-10-29-w26-catchup.md](web/landing-2026-10-29-w26-catchup.md) | Catch-up b1a2fc3d1..75f433f56 (incl. trains W21-W25): Settings regroup (376), counter dialogs and print invoice (W-783, SA-1026), tenant-day dates, 44px edit row, typed enum mirrors |
| [web/landing-2026-10-30-w26r-w28b.md](web/landing-2026-10-30-w26r-w28b.md) | Trains W26r, W27, W28b + #3895 (75f433f56..f732d6209): settings search memory, model selects, counter default tender, one-time password on screen, mobile payments |
| [web/landing-2026-10-30-w29c.md](web/landing-2026-10-30-w29c.md) | Train W29c (f732d6209..69f92c761): till gates, held unit, dunning, phone strip, money formatter, finance toasts, promotions off |
| [web/landing-2026-10-30-w28a.md](web/landing-2026-10-30-w28a.md) | Train W28a (69f92c761..3ba29d8a5): buyer stale-revision strip, no-pack unit offer, 390px table scroll, CostHistoryCard extract, mobile counter mock |
| [web/landing-2026-10-30-w30a.md](web/landing-2026-10-30-w30a.md) | Train W30a (3ba29d8a5..2a8f10dd7): counter qty/tender/check limits, per-piece price column, paid walk-in Edit Items, run-stop DELIVERED refusal, restriction remedy, tenant-day paid dates, mobile |
| [web/landing-2026-10-31-w30b.md](web/landing-2026-10-31-w30b.md) | Train W30b (2a8f10dd7..7c0b6fc68): hand-over restriction ack and refusal polish, barcode setting, promotions predicate, one sale-line mapping, low-stock badges, mobile |
| [web/landing-2026-10-31-w31.md](web/landing-2026-10-31-w31.md) | Train W31 (71bceace8..f7f933b18): counter camera strip, price history beside a line, new customer and new item windows, Store pickup and Ready for pickup notice |
| [web/landing-2026-10-31-w32.md](web/landing-2026-10-31-w32.md) | Train W32 (f7f933b18..19c76c964): choose-role step after sign-in, Customer order emails card, mobile parity row |
| [web/landing-2026-10-31-w33.md](web/landing-2026-10-31-w33.md) | Train W33 (bcd125bc7..3d0bb0d6e): return form and detail count each line in its own unit, Reopen order hidden on a locked order |
| [web/landing-2026-10-31-u.md](web/landing-2026-10-31-u.md) | Train U (3d0bb0d6e..5a75a5e72): till doors (`useArmedEnter`, price history no preselected row, tender arm), silent camera toast, builder camera clock |
| [web/landing-2026-10-31-v.md](web/landing-2026-10-31-v.md) | Train V (5a75a5e72..56b0991a8): Count / Adjust window and Adjust reason, warned unvoid, time zone prompt, till shows the remembered price |
| [web/landing-2026-10-31-x.md](web/landing-2026-10-31-x.md) | Train X (b6fa8f21a..5503f21974): stepper in the selling unit, Drafts button on the till, pickup wording, Invoice step and Create invoice, one Escape per layer, History word |
| [web/landing-2026-10-31-y.md](web/landing-2026-10-31-y.md) | Train Y (5503f21974..09600c8c59): install banner on home only, one New order menu (`newOrderEntry`), price field names its unit |
| [web/landing-2026-10-31-z.md](web/landing-2026-10-31-z.md) | Train Z (e134d6bd5..ccf3eb39d): ReadyEmailLine, price curve, HeldReturnActions, PdfPreview, stickyPrice, live return quote |
| [web/landing-2026-10-31-n.md](web/landing-2026-10-31-n.md) | Train n (ccf3eb39d..74c94e74f): iOS 16px touch rule, ios-zoom e2e, builder rememberedOf, applyTypedPrice memoryMayBook |
| [web/landing-2026-10-22-w4.md](web/landing-2026-10-22-w4.md) | Landing 2026-10-22 window 4: orders apple-ux r3/r4 train, buyer cart, import Family UI, counter till/returns, payment key dialogs |
| [web/landing-2026-10-17-units-v2-3.md](web/landing-2026-10-17-units-v2-3.md) | Landing 2026-10-17 units-v2-3: price layer, units settings, K-cards, product image actions |
| [web/landing-2026-10-12-r52.md](web/landing-2026-10-12-r52.md) | Landing 2026-10-12 Release 5.2: edit rebase on 409, read-only gate and copy, billing card, counter QA polish, paid-at-sale |
| [web/landing-2026-10-12-r51-r42.md](web/landing-2026-10-12-r51-r42.md) | Landing 2026-10-12 Release 5.1 + 4.2: READ_ONLY refusal copy, hand-over stamp and rows, day close and Z wording, store-only header, edit log |
| [web/landing-2026-10-12-macbook.md](web/landing-2026-10-12-macbook.md) | Landing 2026-10-12 MacBook lane (pushed): merged-draft POS confirm, delivery + POS profile UI, dashboard KPIs never zero |
| [web/landing-2026-10-11-r4.md](web/landing-2026-10-11-r4.md) | Landing 2026-10-11 Release 4: email receipt, counter pass 2, last 7 days, refund slip, POS order page, revision marks |
| [web/landing-2026-10-11-r41.md](web/landing-2026-10-11-r41.md) | Landing 2026-10-11 Release 4.1: day close form and Z view, store-only invoice entry, receipt cashier, closed-day copy |
| [web/landing-2026-10-11-r5.md](web/landing-2026-10-11-r5.md) | Landing 2026-10-11 Release 5: billing strip, read-only gate (WriteButton), Billing status card, buyer seller-unavailable line, profile comps |
| [web/landing-2026-10-10-w22a2-w23.md](web/landing-2026-10-10-w22a2-w23.md) | Landing 2026-10-10 W22a-2 + W23: quick keys, create tenant, readiness card, park, void, zone UI, unit words |
| [web/landing-2026-10-09-w21b-w22a1.md](web/landing-2026-10-09-w21b-w22a1.md) | Landing 2026-10-09 W21b + W22a-1: counter price edit, leave guard, live cart persist, discount reapply, variant pickers, family cascade |
| [web/landing-2026-10-08-w21a.md](web/landing-2026-10-08-w21a.md) | Landing 2026-10-08 W21a: counter refund or store credit, Today's sales, register look and exit guard, Settings > Fulfillment (dark) |
| [web/landing-2026-10-06-w4-w10.md](web/landing-2026-10-06-w4-w10.md) | Landing 2026-10-06 (windows 4 to 10): order actions by role, business profile picker, billing confirm sheets, order suggestions |
| [web/landing-2026-10-01-w12-w27.md](web/landing-2026-10-01-w12-w27.md) | Landing 2026-10-01 w12-w27: settings hub, PO route/detail/scan, scan level/aim/hold, shell handoff, CN edit/void |
| [web/landing-2026-11-01-o.md](web/landing-2026-11-01-o.md) | Train o (5d3b36a508..f0710f769b): one Radix copy and menu close, till receipt tenderRows, price rights copy, no strike above list, workspace memory and four-field signup, marketing metadata/share image |
| [web/landing-2026-11-01-p.md](web/landing-2026-11-01-p.md) | Train p (f0710f769b..f840a6f2f2): return reason, note and price one per product (`patchReturnLine`, `adoptProductValues`), focused field kept in view |
| [web/landing-2026-11-01-q.md](web/landing-2026-11-01-q.md) | Train q (f840a6f2f2..821df84168): default order builder re-prices plain lines to the picked customer (resume reads through customerPricingGate, history-unknown notice, Order again drops Undo), RestrictionRemedyActions keyboard focus, cleanup batch removals (web mocks, InstallAppButton, ReportChart, mobile files, two keeps) |
| [web/landing-2026-11-01-r.md](web/landing-2026-11-01-r.md) | Train r (821df84168..93cfe75d9a): DEMO_CTA "Book a video call" and Contact in the nav (NAV_SLUGS), straight FAQ answers, calendar auto-advance and heading scroll, guessed-address redirects, UmamiScript visitor counting (marketing pages and /signup only), admin WeeklyFunnelCard, FirstRunCard and `lib/api/first-run.ts`, Workspace ID on Settings and AddDriverModal, e2e spec 82 |
| [web/landing-2026-11-01-s.md](web/landing-2026-11-01-s.md) | Train s (93cfe75d9a..5f26068001): Open balance statement sheet, Print and Email buttons, never-sold returns, merge-return-change |
| [web/landing-2026-11-01-t.md](web/landing-2026-11-01-t.md) | Train t (5f26068001..1d20b7f38d): customers list Open balance cell, BuyerOpenBalanceButton, StatementSheetFrame, StatementPrintControl |
| [web/landing-2026-11-01-v.md](web/landing-2026-11-01-v.md) | Train v (7b4cc4b972..d3ab3e7eff): Piece row price input, order-editor Create new product, ?statement drop |
| [web/landing-2026-11-02-w.md](web/landing-2026-11-02-w.md) | Train w (d3ab3e7eff..96aedaf2c0): Privacy and Terms pages, legal-dates helpers, Dependabot group bump |
| [web/landing-2026-11-02-y.md](web/landing-2026-11-02-y.md) | Train y (96aedaf2c0..904cbbec87): FamilyMoveAsk, identity form, static site pages, delete copy |
| [web/landing-2026-11-02-z.md](web/landing-2026-11-02-z.md) | Train z (904cbbec87..93282c147c): customers list edit door, four static site pages, verify fs-read specs |
| [web/landing-2026-11-02-ac.md](web/landing-2026-11-02-ac.md) | Train ac (93282c147c..4b2516c9f2): credit-notes tiles from the summary, live stock note under each order line |
| [web/landing-2026-11-02-ad.md](web/landing-2026-11-02-ad.md) | Train ad (4b2516c9f2..9e782a5dfc): product insights page, cleared tier blank in Quick Edit, site wording, refusal copy |
| [web/landing-2026-11-03-ae.md](web/landing-2026-11-03-ae.md) | Train ae + #4143 (9e782a5dfc..6e9dae10eb): site audit fixes, `/` always home, Open dashboard header script; web only |
| [web/landing-2026-11-03-af.md](web/landing-2026-11-03-af.md) | Train af (6e9dae10eb..d6d5c56cb1): no old look left (site frame, auth card, Company, Contact, 308 redirects) |
| [web/landing-2026-11-03-aj.md](web/landing-2026-11-03-aj.md) | Train aj (d6d5c56cb1..9dfd480c30): home anchor landing, F14 tenant-day dates, product finder at /insights (SA-1087 PR-2) |
| [web/landing-2026-11-03-ak.md](web/landing-2026-11-03-ak.md) | Train ak (9dfd480c30..d833210811): site motion always on, truth pass + HSTS, feature console source chips (F13) |
| [web/landing-2026-11-03-al.md](web/landing-2026-11-03-al.md) | Train al (d833210811..1f6f32a341): 20 use-case cards, site colour and life (W-1129), 22-card pin |
| [web/landing-2026-11-03-an.md](web/landing-2026-11-03-an.md) | Train am (1f6f32a341..06813470de): web editor reads a line's own pack (SA-1097); counter rows show the live stock note (SA-1086 PR-2) |
| [web/landing-2026-11-03-ao.md](web/landing-2026-11-03-ao.md) | Train an (fedb9c4fa7..f9f1a592ed): public site phone pass, mobile.css, wheel on short screens |
| [web/landing-2026-11-03-ap.md](web/landing-2026-11-03-ap.md) | Train ao (f9f1a592ed..f10b57ce34): wheel hover label skips a named piece; PackReadingAsk dialog for the first pack |
| [web/landing-2026-11-03-aq.md](web/landing-2026-11-03-aq.md) | Train ap (f10b57ce34..c8221d4b46): driver StopSheet in my-runs, founder note rewritten on home and company |
| [web/landing-2026-11-04-ar.md](web/landing-2026-11-04-ar.md) | Train ar (c8221d4b46..758c727d58): driver Settle footer and office settle card (PR-S), Create Order key rule |
| [web/landing-2026-11-04-t1.md](web/landing-2026-11-04-t1.md) | Train 1 (758c727d58..8cd7c13e69): product page driver wording, import template and key columns, funnel columns |
| [web/landing-2026-11-04-t2.md](web/landing-2026-11-04-t2.md) | Train 2 (8cd7c13e69..ec9765092c): plan price confirm and move reason, credit-note error copy, per-piece invoice setting |
| [web/landing-2026-11-04-w4.md](web/landing-2026-11-04-w4.md) | Window 4 (ec9765092c..b0e0193854): Refused in every client, Deliver again, site Delivered card, Quick Edit redo bar |
| [web/landing-2026-11-05-w5.md](web/landing-2026-11-05-w5.md) | Window 5 (b0e0193854..b10bad52a0): Reopen order names the live-return sentence |
| [web/landing-2026-11-05-w6.md](web/landing-2026-11-05-w6.md) | Windows 6-9 (b10bad52a0..25034e1228): AI paused and key sentences, Reopen order sentences |
| [web/landing-2026-11-07-slipped.md](web/landing-2026-11-07-slipped.md) | 266095419c..ce0ed80a11: courtesy badge, already-have sentence, home founder-card width, wheel tile removed |
| [web/landing-2026-11-10-w27-w28b.md](web/landing-2026-11-10-w27-w28b.md) | Windows 27 and 28b (415cf84fe0..a64c3774be): confirm-email-change page, units v2 price card fixes, one line-count chip |
| [web/landing-2026-11-11-w29-w31.md](web/landing-2026-11-11-w29-w31.md) | Windows 29-31 (a64c3774be..6ecd409b16): counter auto-park, drag and Sort A-Z on order lines, counter date chip, WP11 Features tab |
| [web/landing-2026-11-12-w32-w34.md](web/landing-2026-11-12-w32-w34.md) | Windows 32 and 34: buyer drags own order lines, operator presence cookie on impersonation (B1304) |
| [web/landing-2026-11-12-w35-w36.md](web/landing-2026-11-12-w35-w36.md) | Windows 35 and 36: order date chip on the regular order, chip follow-ups, scan after a closing dialog |
| [web/landing-2026-11-12-w37.md](web/landing-2026-11-12-w37.md) | Window 37: drag a line in the order builder and till, New sale date chip |
| [web/landing-2026-11-13-bk-fixes.md](web/landing-2026-11-13-bk-fixes.md) | Expired verify link + resend, customer-role staff gate (seesStaffControls), site print and motion, spec 85 |
| [web/landing-2026-11-15-w40-42.md](web/landing-2026-11-15-w40-42.md) | Windows 40 to 42: Reopen confirm copy, one scan run-start rule (lib/scan-run.ts), counter Escape and Alt+D fixes, staff app polish (B9, B13, B20, B22) |
| [web/landing-2026-11-15-w43-46.md](web/landing-2026-11-15-w43-46.md) | Windows 43 to 46: embedded Checkout host and panel (lib/checkout-embedded.ts), buyer Orders and Deals chips, paid-in-advance chip, Billing row and "How customers pay you" in Settings, admin plan price confirm |
| [web/landing-2026-11-15-w47.md](web/landing-2026-11-15-w47.md) | Window 47: discount tax base in the invoice, estimate and till footers (lib/discount-tax-base.ts) |
| [web/landing-2026-11-15-w48.md](web/landing-2026-11-15-w48.md) | Window 48: staff shell (build-operator-nav, open nav groups), scan clock rename, billing return redirects |
| [web/landing-2026-11-16-w49-51.md](web/landing-2026-11-16-w49-51.md) | Windows 49 and 51: toast copy for the paid-order edit refusal |
| [web/landing-2026-11-16-w52.md](web/landing-2026-11-16-w52.md) | Window 52: buyer sentence for a delivered order (web portal and mobile) |
| [web/landing-2026-11-19-w54-59.md](web/landing-2026-11-19-w54-59.md) | Windows 54-59: one settings Business card, receivable footer, plan-gated AR links, RecordCard and FiltersDisclosure, optimize copy |
| [web/landing-2026-11-19-site-wheel.md](web/landing-2026-11-19-site-wheel.md) | #4367: the home wheel fits its box (one pose, legend, end-state trial button), the snap stops throwing scroll, spec 84 on the local lane |
| [web/landing-2026-11-21-w38.md](web/landing-2026-11-21-w38.md) | Window 38: phone cards, command palette from the menu, pay-one-invoice, nav-index.ts, invoice layout card, sent-invoice confirm, counter lines, estimate form, import skip notice |
| [web/landing-2026-11-23-w39.md](web/landing-2026-11-23-w39.md) | Window 39: pinned sidebar layout, sort memo, card payment link block, shared inventory modal panel, bill line unit editor, Family - Variant names |
| [web/landing-2026-11-23-w40.md](web/landing-2026-11-23-w40.md) | Window 40: Create PO scan bar, PO line on hand, counter return line and Credit word, sidebar order and hidden |
| [web/landing-2026-11-23-w41.md](web/landing-2026-11-23-w41.md) | Window 41: counter part or no payment (tenderIntent, on-account button), buyer credit tile, Credit column |
| [web/landing-2026-11-23-w42.md](web/landing-2026-11-23-w42.md) | Window 42: one check one receipt (list, detail, toast), buyer invoice account rows, buyer payment status words |
| [web/landing-2026-11-24-w43.md](web/landing-2026-11-24-w43.md) | Window 43: group receipt card, PO retry and product lock, buyer portal home and issue date |
| [web/landing-2026-11-24-w44.md](web/landing-2026-11-24-w44.md) | Window 44: dashboard overdue days on the business day, new-sale quantity, middle dot, Credit word |
| [web/landing-2026-11-24-w45.md](web/landing-2026-11-24-w45.md) | Window 45: create a supplier bill from a purchase order (PO detail link, bill modal prefill) |
| [web/landing-2026-11-24-w46.md](web/landing-2026-11-24-w46.md) | Window 46: counter quantity hold, seller switcher landing, line note list, payment link card, invoices Follow up view, PO detail by ids |
| [web/landing-2026-11-25-w47.md](web/landing-2026-11-25-w47.md) | Window 47: payment link panel on the tenant pricing card, Stock tab one layout per width, whole-catalog census, estimate screens on the moves table |
| [web/landing-2026-11-25-w48.md](web/landing-2026-11-25-w48.md) | Window 48: typed sums in order builder boxes, buyer quantity limit, box price labels and box counts, edit leave guard and one-flight adjustment, list URL sort and search trim, no yearly offer, dead exports |
| [web/landing-2026-11-26-w49.md](web/landing-2026-11-26-w49.md) | Window 49: buyer edit grid steps by the box, cart clamp, Modal scrolls by default, linked order preview, far-from-list note, yearly offer gate, site rename |
| [web/landing-2026-11-27-w50.md](web/landing-2026-11-27-w50.md) | Window 50: stock count and PO screen slips, counter return footer and over-total warning, auth shell colour tokens, closed popups skip the catalog read |
| [web/landing-2026-11-27-w51.md](web/landing-2026-11-27-w51.md) | Window 51: one invoice status rule and legend, staff invoice copy, payment terms select, staff refund dialog, count tab replaces, site port, e2e site helpers |
| [web/landing-2026-11-28-w52.md](web/landing-2026-11-28-w52.md) | Window 52: fixed copy for the card-first and plan-pick refusals |
| [web/landing-2026-11-29-w54.md](web/landing-2026-11-29-w54.md) | Window 54: phone footer keeps every link, PO scan bar on draft edit, admin term previews, operator e2e session refresh, driver regulated copy |
| [web/landing-2026-11-30-w55.md](web/landing-2026-11-30-w55.md) | Window 55: customer Money card and invoice history tab, invoice category headings, product Sales card with range, returns and margin, refund toast wording, Purchase charge movement label |
| [web/landing-2026-12-01-w56.md](web/landing-2026-12-01-w56.md) | Window 56: grid keyboard hook for inline PO editing (`use-grid-nav`), BILL_ONLY read as LOCKED |
| [web/landing-2026-12-02-w57.md](web/landing-2026-12-02-w57.md) | Window 57: sidebar editor, payment form from the preview plan, list kit part 2b, reports picker and run panes below md, plan checkout and credit-limit guard |
| [web/landing-2026-12-03-w58.md](web/landing-2026-12-03-w58.md) | Window 58: rows per page on Customers and Invoices (useListPageSize, default card), buyer dashboard price, stock reset preview |
| [web/landing-2026-12-03-w59.md](web/landing-2026-12-03-w59.md) | Window 59: new-invoice notes and terms clear for good (useClearableText), edit page sends a blank |
| [web/landing-2026-12-04-b1659-b1660.md](web/landing-2026-12-04-b1659-b1660.md) | B1660 PR-1: Undo for an inline return's credit memo (UndoReturnSheet, ReturnBackedNotice) |
| [web/landing-2026-12-05-w60.md](web/landing-2026-12-05-w60.md) | 2026-12-05: one status rule on invoice detail, credit notes kit list, invoice license guard, History panel, payment plan form, supplier planner |
| [web/landing-2026-12-21.md](web/landing-2026-12-21.md) | 2026-12-21: stock movement chosen day, admin reset card, next-step messages, 44 px eye buttons, sales card money columns, price contrast |
