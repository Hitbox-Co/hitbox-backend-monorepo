# Discounts and coupons: design and open rules

> **Status: backend built (migration not applied, see section 8).** Sections 1 to 7 are the design and
> the rules as agreed; **section 8 is what was actually built, where it differs from the design, and what is
> not done.** The four open rules were decided: one code plus combinable automatic offers (Q1), tax recomputed
> on the discounted amount (Q2), coupon usage never restored after a refund (Q3), royalty on the discounted
> price (Q5). Q4, Q6 and Q7 use the stated defaults.

Scope of this repository (backend): a new `discounts` package, its hooks into orders, payments, tax and
finance, and the staff and buyer APIs. The admin dashboard and the mobile app are separate repositories;
they get a prompt each once the API contract below is stable.

---

## 1. What already exists (so we reuse it, not duplicate it)

| Piece | State today | Used by discounts |
|---|---|---|
| `Order.discountAmount`, `OrderLine.discountAmount` | Columns exist, **always 0**, no engine | Filled by the engine |
| `OrderLine.lineTotal` | `subtotal + shippingAmount - discountAmount` | Already the right formula |
| `OrderLine.taxRate/taxAmount` | Prices are tax **inclusive**; `taxAmount` is the tax contained in `subtotal` | Must be recomputed on the discounted amount (rule R2) |
| `placeOrder` (one transaction) | Prices lines, freezes tax + shipping snapshots, holds units, computes the order total | Gets the discount allocation before the total is fixed |
| `markPaid` / `markFailed` / `cancelUnpaid` / expiry sweep | Settle or release all holds of an order | Redeem or release the coupon reservation in the same places |
| One PaymentIntent for `order.amount`, amount verified against the webhook | Works | Unchanged: it simply sees the discounted `order.amount` |
| Line-level refunds with guarded `refundedAmount <= lineTotal` | Works | Already refunds **what the line cost after discount**, because `lineTotal` is net |
| Markets, `DropPrice` per market, `MarketCountry` | INR/USD | Coupon market scope |
| Permission catalog (`order:manage:global` style) and per-capability route guards | Works | New `discount:read` / `discount:manage` |
| `createRateLimiter` (Redis-backed, per IP or per user) | Works | Coupon validation endpoints |
| Audit recorder (strict) and event catalog table | Works | New `discount.*` events, **must be added to the catalog and seeded** (`pnpm db:seed:audit`) |
| Invoice built from line snapshots, shipping as separate lines | Works | Needs a discount per line (rule R3) |
| Royalty accrual per unit on `OrderLine.unitPrice` | Works | Needs the discounted unit price (rule R6) |

Nothing in the code base is a pricing engine to extend: pricing is `DropPrice` lookup plus tax and shipping
resolution inside `placeOrder`. The discount engine is a **pure function over already-priced lines**, called
from `placeOrder` and `quote`, so there is still one pricing path.

---

## 2. Architecture

New package `packages/discounts` (same layout as the others: `domain`, `repository`, `service`,
`controller`, `dto`, `module.ts`, own `prisma/discounts.prisma`).

```text
orders / payments ──(consumer-defined port IDiscountEngine)──> discounts
   evaluate(input)      pure: validate + calculate, no writes (quote, cart, review screen)
   reserve(tx, ...)     inside placeOrder's transaction: locks, checks limits, writes reservation
   redeem(tx, orderId)  inside markPaid
   release(tx, orderId, reason)  inside markFailed / cancel / expiry sweep
```

Rules of the road: orders and payments never read discount tables; discounts never read order tables
except through a small port (`IOrderHistory`: has this user paid orders, how many) that orders implements.
Bootstrap wires both, and checks the shapes by assignment as it does elsewhere.

### 2.1 Models (all new, nothing duplicated onto orders)

```text
Discount            a campaign: name, description, campaignKey (unique), type PERCENTAGE|FIXED_AMOUNT|FREE_SHIPPING,
                    value, scope ORDER|LINE_ELIGIBLE, status DRAFT|ACTIVE|PAUSED|ARCHIVED, startsAt, endsAt,
                    maxDiscountAmount, minOrderAmount, markets/currency, firstOrderOnly, newUserOnly,
                    combinable, priority, refundPolicy, limits (maxRedemptions, maxPerUser), isAutomatic
DiscountTarget      many rows per discount: kind PRODUCT|SKU|COLLECTION|ARTIST|CATEGORY, targetId (or text for
                    category), mode INCLUDE|EXCLUDE
DiscountMarket      discount x market (so "India only", "US only", "both") and currency per market
Coupon              a code under a discount: code (unique, stored upper-case), isActive, maxRedemptions,
                    maxPerUser, assignedUserId?, redeemedCount, reservedCount, expiresAt?
CouponReservation   one per order using a coupon: status RESERVED|REDEEMED|RELEASED, orderId (unique per
                    coupon), userId, reservedAt, expiresAt, redeemedAt, releasedAt, releaseReason
OrderDiscount       one per discount on an order: orderId, discountId, couponId?, codeSnapshot, nameSnapshot,
                    type/value snapshot, amountMinor, refundPolicy snapshot
OrderLineDiscount   one per (order line x order discount): orderLineId, orderDiscountId, amountMinor
CartCoupon          the coupon a buyer applied to their cart (user unique): code, appliedAt
```

Existing `OrderLine.discountAmount` = sum of its `OrderLineDiscount`; `Order.discountAmount` = sum of its
`OrderDiscount`. The snapshots on `OrderDiscount` are what keep old orders correct when a campaign is edited
or archived. A campaign is never hard-deleted once redeemed or reserved (archive only).

Constraints and indexes: `Coupon.code` unique; `CouponReservation (couponId, orderId)` unique (this is the
idempotency key); partial indexes on `status IN (RESERVED, REDEEMED)` for the limit counts; `DiscountTarget`
indexed by `(kind, targetId)`.

Migration: purely additive (new tables and enums). No backfill. `CartCoupon` and the discount columns already
on orders need no data change.

---

## 3. Money: integer minor units

All calculation is in integer minor units (paise / cents) via the existing `toMinorUnits` / `fromMinorUnits`,
never `Decimal` arithmetic across lines and never floats.

1. Eligible base per line = the line's `subtotal` in minor units (tax-inclusive price x quantity). Shipping is
   not discountable except by a `FREE_SHIPPING` discount.
2. `PERCENTAGE`: `floor(base x bps / 10000)`, per scope total, then capped. `value` is stored in basis points
   (10% = 1000), so no fractions.
3. `FIXED_AMOUNT`: the value in the **order's currency** (a campaign carries one value per market currency, so
   "INR 200 off" and "USD 3 off" are separate numbers; there is no conversion).
4. Caps, in order: `maxDiscountAmount`, then never more than the eligible base (a discount cannot make a line
   negative).
5. **Allocation across lines** (order-level and multi-line scope): pro rata by eligible line base using the
   **largest remainder** method, so the per-line amounts add up to the total to the last minor unit, and the
   result is deterministic (ties by line position).
6. Original price and discounted price are kept separately: `OrderLine.subtotal` stays the original,
   `discountAmount` is the allocation, net = `subtotal - discountAmount`.

---

## 4. Rules that are decided by the existing code (defaults, change only if wrong)

**R1. Discounts apply to the tax-inclusive price.** The buyer sees "Subtotal 60.00, discount -6.00".

**R2. Tax is recomputed on the discounted amount.** For each line, `taxAmount = net - net / (1 + rate)` on
the net (after discount), rounded the same way as today. The tax snapshot (rate, type, configuration id) is
unchanged; only `taxAmount` changes. This is the usual treatment of a price reduction given at the time of
sale (the invoiced value is the value actually charged) and is a statutory question: **have your tax adviser
confirm it for India (GST) and the US states you sell into** before launch.

**R3. Invoice.** One invoice per order, each line at its discounted price: the line's unit price on the
invoice is `net / quantity` (net of tax as today), and a "Discount" is shown in the line's description, not as
a negative line. Total still equals `order.amount`.

**R4. Shipping.** `FREE_SHIPPING` sets the shipping of the eligible lines to 0 and records the amount waived.
Percentage and fixed discounts never touch shipping.

**R5. Stripe.** Unchanged mechanism. `order.amount` already includes the discount, the PaymentIntent is
created for it, and the existing amount-vs-event verification applies. Stripe promotion codes are not used.

**R6. Royalty.** Accrued on the discounted unit price (what the buyer paid), per unit, as today. This makes a
coupon reduce the artist's royalty unless a campaign says the platform absorbs it (**OPEN**, Q5).

**R7. Refunds.** A line's refundable balance is `lineTotal - refundedAmount`, and `lineTotal` is already net
of discount, so a refund can never return more than was paid. Refunding one unit of a multi-unit line refunds
at most `lineTotal / quantity` of the net. Partial and full refunds keep the existing guarded SQL.

**R8. Validation order and error codes.** The 14 checks run in the order of your list and stop at the first
failure; codes are exactly `INVALID_COUPON`, `COUPON_NOT_STARTED`, `COUPON_EXPIRED`, `COUPON_INACTIVE`,
`COUPON_USAGE_LIMIT_REACHED`, `USER_USAGE_LIMIT_REACHED`, `MINIMUM_ORDER_NOT_MET`, `MARKET_NOT_SUPPORTED`,
`CURRENCY_MISMATCH`, `PRODUCT_NOT_ELIGIBLE`, `USER_NOT_ELIGIBLE`, `FIRST_ORDER_ONLY`, `NEW_USER_ONLY`,
`COUPON_NOT_COMBINABLE`, `EXCLUDED_PRODUCT_IN_CART`, each with a buyer-safe message. An unknown code and a
code assigned to someone else both answer `INVALID_COUPON`, so the response never reveals that a restricted
code exists.

**R9. Redemption lifecycle** `AVAILABLE -> RESERVED -> REDEEMED`, with `RELEASED` on failure.
- Entering a code only validates (no state change).
- `reserve` runs inside `placeOrder`'s transaction: it locks the coupon row (`FOR UPDATE`), takes a
  transaction-scoped advisory lock on `(coupon, user)`, counts live reservations + redemptions against both
  limits, and inserts the reservation. The unique `(couponId, orderId)` makes a retried checkout idempotent.
- The reservation expires with the order's stock hold (`INVENTORY_HOLD_SECONDS`); the existing sweep
  releases it with the order.
- `redeem` runs in `markPaid` (idempotent: only `RESERVED -> REDEEMED`). `release` runs in `markFailed`,
  cancel and expiry (only `RESERVED -> RELEASED`; a `REDEEMED` one is never released).
- A duplicate Stripe webhook hits the existing replay guard first, and `redeem` is idempotent anyway.

**R10. Security.** Validation always uses the authenticated user, never a user id in the body. Rate limit on
`/coupons/validate`, `/cart/apply-coupon` (per user, and per IP for the unauthenticated shape): default 10 per
minute per user, 30 per minute per IP. The amount is never read from the client. Admin routes use
`discount:read` / `discount:manage`, platform-wide scope, every change audited.

**R11. Stacking engine shape.** Discounts are evaluated in `priority` order. A discount flagged
`combinable: false` excludes all others; combinable ones apply in sequence on the **remaining** base of each
line (so two 10% coupons give 19%, not 20%), each capped by what is left. The exact policy is **OPEN** (Q1).

**R12. Cart.** The applied coupon is stored on the cart (`CartCoupon`) and revalidated at every step (cart,
delivery, review, checkout) and again, authoritatively, inside `placeOrder`. A coupon that stops being valid
between steps is dropped with a clear reason, never silently, and the totals are recalculated before payment.

**R13. Resume.** `POST /checkout/:orderId/resume` returns the existing order with its frozen discount; the
discount is not re-evaluated on resume (the order was priced at placement, like tax and shipping).

---

## 5. Open business rules (decisions needed before building)

**Q1. Stacking.** Options: (a) **one coupon code per order, plus any number of automatic discounts that are
flagged combinable** (default); (b) several codes at once; (c) strictly one discount of any kind per order.
This changes the cart API (`code` vs `codes[]`).

**Q2. Tax on a discount** (rule R2). Default: recompute tax on the discounted amount. Alternative: keep tax
as computed on the full price. Needs your tax adviser's answer; the default is the common one.

**Q3. Coupon after a refund.** Default: **never restore** usage automatically. Alternative: a per-campaign
`refundPolicy` of `NEVER` | `RESTORE_ON_FULL_REFUND` | `RESTORE_ON_ANY_REFUND`, restoring the redemption only
when the policy says so. The column is cheap to add now; the restore logic is only built if you want it.

**Q4. "New user" and "user segment".** There is no segment model today. Default: *first order only* = no
earlier paid order by the user; *new user only* = account created within N days (campaign setting, default 30)
and no paid order; "segment" for v1 = a coupon **assigned to specific users** (and optionally a role or
market). Real segments (VIPs, lapsed buyers) are a separate feature.

**Q5. Royalty on discounted sales** (rule R6). Default: royalty on the discounted price (artist bears the
discount with the platform). Alternative: royalty on the full price, the platform absorbing the coupon, which
needs a per-campaign switch and a finance entry for the difference.

**Q6. Free shipping when shipping is zero anyway.** Default: allowed, records 0 waived (harmless).

**Q7. Minimum order value** is checked against the **eligible subtotal before discount**, in the order's
currency (default), not the eligible-lines-only amount and not including shipping.

---

## 6. API contract (adapted to the existing routing)

Staff (`/api/v1/admin/discounts`, platform-wide, `discount:read` / `discount:manage`):

| Method | Path | Purpose |
|---|---|---|
| POST / GET | `/discounts` | Create / list (filters: status, type, market, campaign, date range) |
| GET / PATCH | `/discounts/:id` | Read / edit (type, value, scope and targets are locked once a coupon is reserved or redeemed; limits, dates, status stay editable) |
| DELETE | `/discounts/:id` | Archive; permanent delete only if never reserved or redeemed |
| POST | `/discounts/:id/coupons` | Create a code, generate one, or bulk-generate N unique codes (`prefix`, `count`, `length`) |
| GET / PATCH | `/discounts/:id/coupons`, `/coupons/:couponId` | List, disable, assign a user |
| GET | `/discounts/:id/redemptions` | Redemption history (user, order, amount, status) |
| GET | `/discounts/summary`, `/discounts/export` | Dashboard numbers and CSV |

Buyer (`/api/v1`): `POST /coupons/validate`, `POST /cart/coupon` (apply) and `DELETE /cart/coupon` (remove),
`GET /coupons/available` (only codes **assigned to that user**), `GET /coupons?marketId=` (codes marked `isPublic` plus assigned ones, per market). Cart, quote and checkout responses gain `discount` (code, name, total) and
per-line `discountAmount` / `netAmount`. The existing `POST /checkout` and `/checkout/quote` accept an optional
`couponCode` (a convenience; the cart-applied coupon is the normal path).

---

## 7. Build plan

1. Migration and package skeleton (models, permissions, audit events, seed).
2. Pure engine: eligibility, calculation, allocation, validation, with unit tests (the 24 scenarios).
3. Reservation, redemption, release inside the order transactions; amount and webhook tests.
4. Staff API, buyer API, cart coupon, rate limits, audit.
5. Tax, invoice, royalty and report adjustments (R2, R3, R6).
6. Docs, then a prompt each for the admin dashboard and the mobile app.

---

## 8. As built

### 8.1 Where the code is

| Piece | Location |
|---|---|
| Schema | `packages/discounts/prisma/discounts.prisma`; migration `20261207100000_discounts_and_coupons` (additive, 8 tables, nothing dropped) |
| Pure engine (no database, no clock) | `packages/discounts/src/domain/engine.ts`, `money.ts`, `errors.ts` |
| Persistence and lifecycle | `packages/discounts/src/repository/discount.repository.ts` (load rules, reserve, redeem, release) |
| Staff API | `discount-admin.{repository,service}.ts`, `controller/discount.controller.ts`, `module.ts` |
| Orders hook (port `IDiscountPricing`) | `packages/orders/src/domain/interfaces/discount-pricing.interface.ts`, used in `order-write.repository.ts` |
| Quote hook (port `IDiscountPreview`) | `packages/payments/src/domain/interfaces/discount-preview.interface.ts`, used in `checkout.service.ts` |
| Wiring | `apps/backend/src/bootstrap.ts`, `routes.ts` |

### 8.2 Order flow

1. `placeOrder` prices every line, freezes tax and shipping, then calls `discounts.quote` (outside the
   transaction): the engine validates the coupon (a bad one answers 400 with its code and nothing is written),
   finds the automatic offers, and returns a per-line allocation in minor units.
2. Per line: `discountAmount` = item discount **plus shipping waived**; `lineTotal = subtotal + shippingAmount - discountAmount`
   (the formula in `orders.prisma`). `shippingAmount` keeps the shipping that was quoted. The split is frozen in
   `OrderLine.snapshot.discount = { itemAmount, shippingWaived }`. `Order.discountAmount` is the sum.
3. Tax inside the price is recomputed on `subtotal - itemAmount` (R2). Free shipping does not change tax.
4. Inside the order transaction, last: `discounts.reserve` locks the coupon row (`FOR UPDATE`), takes an advisory
   lock on (coupon, user), recounts live uses against both limits, inserts `CouponReservation(RESERVED)` and the
   `OrderDiscount` / `OrderLineDiscount` snapshots. A limit lost to a concurrent buyer throws and rolls the whole
   order back, stock holds included.
5. `markPaid` -> `redeem` (RESERVED to REDEEMED, guarded). `markFailed`, `cancelUnpaid` and the expiry sweep ->
   `release` (RESERVED to RELEASED only; a REDEEMED coupon is never released).
6. Stripe is unchanged: the PaymentIntent is for `order.amount`, which already includes the discount, and the
   existing amount-vs-event check applies. A discount that would make the total zero is refused
   (`DISCOUNT_COVERS_TOTAL`): Stripe cannot charge nothing.
7. Invoice (R3): a discounted line is invoiced at what was paid, as one line for the quantity named
   "... (discount applied)"; shipping waived is not invoiced. Royalty (R6): `netUnitPrice` =
   `(subtotal - itemAmount) / quantity`. Refunds (R7) were already net: they cap at `lineTotal - refundedAmount`.
   Dashboard revenue already sums `lineTotal`.
8. The checkout key includes the coupon code, so retrying the same basket with a different code is a new order,
   not a resume of the one priced without it.

### 8.3 Stacking as built (Q1)

At most one coupon code per order. A code whose discount is not `combinable` stands alone. A combinable code
also takes every combinable automatic discount. With no code, automatic discounts apply by `priority`: a
non-combinable one on its own, combinable ones together. Discounts apply in priority order, each on what the
previous left, so two 10% give 19%. A bad **coupon** throws; an automatic offer that does not qualify is
skipped quietly. Validation order and error codes are exactly R8; an unknown code and a code assigned to someone
else both answer `INVALID_COUPON`.

### 8.4 API as built

Staff, `/api/v1/admin/discounts`, platform-wide. **Permissions reuse `order:read` (read) and `order:manage`
(write) with `globalOnly`**, like shipping setup, instead of new `discount:*` permissions: no permission seed is
needed, and whoever administers orders administers the offers on them.

| Method | Path | Purpose |
|---|---|---|
| GET / POST | `/` | List (status, q, page) / create |
| GET / PATCH / DELETE | `/:id` | Read (with usage: orders and money taken off) / edit / archive (DELETE archives, it never removes) |
| GET / POST | `/:id/coupons` | List / create one code, a pasted list, or a generated batch (`generate: { count, prefix, length }`, up to 1000) |
| PATCH | `/coupons/:couponId` | Enable or disable, limits, assign to a user, expiry |
| GET | `/:id/redemptions` | Redemption history (code, order, user, status, amount) |

Buyer:

| Method | Path | Purpose |
|---|---|---|
| POST | `/coupons/validate` | The checkout quote for a basket **with a coupon** (same body as `/checkout/quote`, `couponCode` required). 200 `{ valid, discount, totals, lines }`, or 400 with the coupon error code. Nothing is reserved |
| POST | `/checkout/quote` | Now accepts `couponCode`; returns `discount`, per-line `discountAmount`, `totals.discountAmount` |
| POST | `/checkout` | Now accepts `couponCode`; validated again, authoritatively, in `placeOrder` |
| GET / PUT (or POST) / DELETE | `/cart/coupon` | Show / apply / remove the coupon on the buyer's cart. Apply checks only what does not depend on the basket (exists, is theirs, live, usage left) |
| GET | `/coupons/available` | Codes **assigned to the buyer** that are still usable |
| GET | `/coupons?marketId=<uuid>` | The picker for the app: codes an admin marked `isPublic` plus those assigned to the buyer, live (started, not expired, active, usage left) and valid in that market. Each item: `code, name, description, type, scope, percentBps, fixedMinor, currency, maxDiscountMinor, minOrderMinor, firstOrderOnly, newUserOnly, assignedToYou, expiresAt`. Basket rules are shown, not enforced; the app still applies via `/cart/coupon`. Codes with `isPublic = false` are never listed |

The stored cart coupon is for the app to show and re-check; **the app sends the code explicitly** in
`/checkout/quote` and `/checkout`, so the amount is always computed server-side from the live rules.

Rate limits (R10): `/coupons/validate` 10 per minute per user and 30 per IP; `/cart/coupon` apply the same.
Every staff change is audited: `discount.create`, `discount.update`, `discount.archive`, `coupon.create`,
`coupon.update`.

### 8.5 Differences from the design, and what is not built

- **No `refundPolicy` column.** Q3 was decided as never restore, so nothing needs it. Adding restore later is
  a column plus one call in the refund path.
- **No `/discounts/summary` or `/discounts/export`.** The detail endpoint returns usage for one discount; a
  cross-campaign summary and the CSV are not built.
- **No hard delete and no field locking.** DELETE archives. Editing a discount that has redemptions is allowed
  because orders keep their own snapshot; changing the value affects only future orders.
- **Targets**: `PRODUCT`, `COLLECTION`, `ARTIST`, `CATEGORY` (include or exclude). No SKU-level target.
- **Order detail** shows the amounts but not the coupon code; the code is in `OrderDiscount` and the
  redemption list.
- **Usage counting** for discount-level limits counts orders that are paid or still pending payment, so an
  unpaid order that is past its hold counts until the sweep cancels it (minutes).
- **Currencies** are assumed two-decimal (INR, USD), like the rest of orders.
- **Free orders** are refused, not supported.

### 8.6 What you must do

1. Review and apply the migration `20261207100000_discounts_and_coupons` (scratch database first).
2. Run `pnpm db:seed:audit`: the five new event types must exist in `AuditEventType` or a staff change returns 500 after saving (the same trap the shipping events had).
3. Have your tax adviser confirm R2 (tax recomputed on the discounted amount) for India GST and the US states you sell into.
4. Not verified against a real Postgres: the row locks, the advisory locks and the raw SQL usage counts. The logic around them is unit-tested with a faked database; run a concurrent-redemption test on a scratch database before launch (two buyers racing for the last use of a code).

