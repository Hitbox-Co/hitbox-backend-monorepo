# The royalty lifecycle

This document follows one collectible from purchase to the artist's payout, through the code.

> **Scenario**
> LeBron 'Game-Worn' Jersey #23 · artist `artist_123` · product `product_456`
> Royalty 15% of net profit · market USD · COGS $25 · sale price $100

> **Changed in December 2026.** Royalties used to accrue only when the buyer tapped the tag (the
> claim), and payouts were a manual threshold sweep. The artist now earns their share at the
> sale, payouts are quarterly, and a sale is paid only after its 30-day return window has closed.
> The rules are below.

## The rules

1. **The artist earns at the sale.** The royalty is created when the buyer's payment settles, whether or
   not the item is ever claimed. Claim status plays no part in payouts.
2. **The money reaches the company first.** Stripe pays the platform account. The artist's share leaves
   in a quarterly payout.
3. **Payable after the return window.** A sale becomes payable 30 days after payment
   (`ROYALTY_RETURN_WINDOW_DAYS`). A return inside the window cancels the royalty before it is ever paid,
   so returns are settled before the payout is worked out.
4. **Quarterly.** Calendar quarters in UTC (Jan to Mar, Apr to Jun, Jul to Sep, Oct to Dec). A quarter's
   payout covers every sale whose window closed before the quarter's cutoff (the first instant of the
   next quarter). A sale still inside its window at the cutoff rolls into the next quarter.
5. **Net sales.** The payout is the sum of payable sale royalties, less returns, less any deduction
   for a late return.
6. **Late returns are deducted, not clawed back.** A return after the money was paid is not taken
   back from the artist directly. A negative entry is deducted from their next quarterly payout.
   This is internal accounting: the artist's views show the number of returns, never a deduction or a
   negative balance.

## Day 1, 2:15 PM: payment submitted

`POST /api/v1/checkout` → `CheckoutService.checkout`. The order is created `PENDING_PAYMENT` with its
stock holds, and a `PaymentTransaction` is created `INITIATED`. Nothing is owed yet.

## Day 1, 2:16 PM: payment succeeded, and the royalty accrues

`POST /webhooks/payments/stripe` → `PaymentService.settle`:

1. `PaymentTransaction` → `SUCCEEDED` (the guarded status change is the idempotency).
2. `Order` → `PAID`, reservations → `COMMITTED`.
3. `FinanceLedgerEntry`: `SALE_REVENUE`, `CREDIT`.
4. `payments.payment.succeeded` is published.

Finance subscribes to that event (`packages/finance/src/module.ts`) and calls
`RoyaltyAccrualService.accrueForOrder`:

1. `orderRevenue.findAccruableUnitsForOrder(orderId)` returns every unit the order sold, through
   orders' adapter. Each unit is priced at what was paid for it (discounts included), at its own drop's
   cost, and comes with its `OrderLineUnit` id and the sale time (`Order.paidAt`). Units already taken
   back on a refund are left out.
2. A unit that already has an original entry is skipped. That covers a redelivered event, the quarterly
   catch-up, a unit accrued at the claim before the change, and a unit a return already cancelled.
3. `resolveRule(rules, saleAt, sale)`: most specific first (**product → collection → artist →
   organization**), using the rule in force **at the sale**. A rule only counts when **every** scope
   field it sets matches the sale (`ruleMatchesSale`). A drop rule that also carries the drop's
   artist and organization therefore applies to that drop only, never to the artist's other drops.
   Entries priced wrongly before this check existed can be corrected with
   [re-price](api-reference.md#re-pricing-a-sale).
4. `calculateRoyalty`:

   ```text
   netProfit = 100.00 − 25.00 = 75.00
   amount    = 75.00 × 15 / 100 = 11.25
   ```

5. A `RoyaltyLedgerEntry` is written as `ACCRUED`, with `orderLineUnitId`, `saleAt`, and
   `eligibleAt = saleAt + 30 days`. The `accrualKey` is
   `sale:<orderLineUnitId>:rule:<ruleId>:payee:<payeeId>` and is UNIQUE.
6. `FinanceLedgerEntry`: `ROYALTY_EXPENSE`, `DEBIT`. Audit: `royalty.accrue`.

The handler swallows its own errors: a royalty that could not be posted must not fail a payment webhook.
It is logged, and the quarterly run's catch-up accrues it before any payout.

Everything is `Prisma.Decimal`. A sale below cost owes nothing, and a zero accrual writes no row.

## Day 6: the tag is tapped

Claims writes the claim and orders links it to the unit (`OrderLineUnit.claimId`). **This does not
affect the royalty**: it was earned on day 1, and a unit that is never claimed is paid all the same.

## Day 12: a return inside the window

The refund path (`RefundService.process`, through the `IRoyaltyReversal` port) calls
`reverseForOrder` with the units taken back, by `orderLineUnitId`. The entry is still `ACCRUED`
(it is not payable until day 31), so it is marked `REVERSED`. An `AdjustmentEntry`
(`REFUND_REVERSAL`) points at it, and the royalty expense is credited back. It never reaches a payout.

A return still **in flight** at payout time (requested, awaiting the item, or approved but not refunded)
holds that sale back. Payments' `OpenReturnsAdapter` tells finance which units are held, and they are
paid in a later quarter once the return is rejected or completed.

## Quarter end: the payout run

The server runs it itself (`apps/backend/src/jobs/quarterly-payout-trigger.ts`, started from
`server.ts`). It checks every hour (`ROYALTY_PAYOUT_CHECK_INTERVAL_SECONDS`, default 3600), and
in the first 7 days of each quarter runs the payout for the quarter that just ended, once per
process. A failed run retries on the next check. Several instances or a restart are safe: a
second run pays nothing. The in-server run's catch-up looks back two quarters only.

Set `ROYALTY_PAYOUT_CHECK_INTERVAL_SECONDS=0` to turn it off and use an external cron instead.
`pnpm jobs:royalty-quarterly-payout` (`apps/backend/scripts/royalty-quarterly-payout.ts`) runs the
same thing by hand, with `--quarter` and `--dry-run`. Its catch-up checks every settled order, so
use it for the one-off backfill of older orders. Both call `FinanceModule.quarterly.run`:

1. **Catch-up accrual.** Every settled order paid before the cutoff goes through `accrueForOrder`,
   which is idempotent. This picks up a missed event, and on the first run it accrues orders that were
   paid before the change and never claimed.
2. **Schedule** (`RoyaltyPayoutService.schedule`). For each payee and currency:
   - Eligible entries are `ACCRUED`, in no batch, with `eligibleAt` before the cutoff. Sales held by an
     open return are dropped. Negative deductions are always included.
   - The total is summed from the entries. If it is zero or negative, nothing is paid and the balance
     carries forward. If it is below the payee's threshold (rule `payoutThreshold`, default `500.00`),
     it carries forward too.
   - A `RoyaltyPayout` is created with `periodLabel` (`2026-Q2`), `payoutPeriodStart` and
     `payoutPeriodEnd`, and its entries move to `PENDING_PAYOUT` through a guarded `updateMany`.
   - A live batch is unique per payee, currency and quarter (a partial unique index), so running the
     job twice pays nothing twice.

`POST /api/v1/admin/finance/payouts/schedule` with `{ "quarter": "2026-Q2", "dryRun": true }` previews
the same thing. A quarter that has not ended is refused (`FINANCE_INVALID_PERIOD`).

Approving and paying stay with people, as before:

| Call | Who | What it means |
| --- | --- | --- |
| `POST /payouts/:id/approve` | a person | "yes, spend this money" |
| `POST /payouts/:id/execute` | finance, with the provider's reference | the provider confirmed it moved; entries → `PAID` |
| `POST /payouts/:id/fail` | finance | it bounced; entries go back to `ACCRUED` for the next run |

## Day 45: a late return

The buyer's return is processed after the royalty was paid (or while it sits in a scheduled batch).
`reverseForOrder` posts a **negative** `ADJUSTMENT` entry (`reversal:<entryId>`, UNIQUE), `ACCRUED` and
payable at once (`eligibleAt = now`). The adjustment's metadata path is `NEXT_PAYOUT_DEDUCTION`. The paid
entry and the paid batch are not changed, and a scheduled batch stays intact. The next quarter's
payout is reduced by the amount. If the deduction is larger than that quarter's sales, nothing is paid
and the rest carries forward.

Disputes lost (`DISPUTE_LOSS`) take the same path, but they do not count as returns.

## What each side sees

| | Staff (`payment-royalty:read:global`) | Artist (`:own`) |
|---|---|---|
| `/royalty-entries` | every row, including deductions; `skuId`, `claimId`, adjustments | original sale entries only; a returned sale shows as `RETURNED`; no `skuId` or `claimId`; no adjustment trail; `payableFrom` |
| `/balances` | `accrued` (may be negative while a deduction waits), `pendingPayout`, `paid`, `reversed`, `outstanding` | `accrued`, `pendingPayout`, `paid`, `outstanding` (never below zero), `returns` (a count) |
| `/payouts` | everything, plus `periodLabel` | their batches; the amount actually paid |

## Where to look in the code

| Concern | File |
| --- | --- |
| The arithmetic and rule resolution | `packages/finance/src/domain/royalty-calculation.ts` |
| Payout quarters | `packages/finance/src/domain/payout-period.ts` |
| Accrual at the sale, reversal, late-return deduction | `packages/finance/src/service/royalty-accrual.service.ts` |
| Quarterly schedule and batch lifecycle | `packages/finance/src/service/royalty-payout.service.ts` |
| The quarterly run (catch-up then schedule) | `packages/finance/src/service/quarterly-payout.service.ts` |
| Units sold per order | `packages/orders/src/domain/order-ledger.adapter.ts` (`OrderRevenueAdapter`) |
| Returns in flight | `packages/payments/src/domain/open-returns.adapter.ts` |
| Artist views | `packages/finance/src/service/finance-ledger.service.ts`, `domain/scope-filter.ts` |
| Scenarios as tests | `packages/finance/tests/quarterly-payout.test.ts`, `royalty-accrual.service.test.ts` |
