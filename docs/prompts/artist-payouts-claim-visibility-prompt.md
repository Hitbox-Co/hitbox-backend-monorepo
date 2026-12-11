# Prompt: client changes for artist payouts and claim visibility

Paste this into the admin dashboard repo and the mobile app repo sessions. Backend reference:
`docs/finance/artist-payouts-and-claim-visibility.md` (section 7) and `docs/finance/api-reference.md`.

---

The backend changed how artists see claims and royalties. Update the client to match. Do not show
anything the API no longer sends, and do not derive it from other fields.

## Rules

- Artists must never see whether their items are claimed or unclaimed, on any screen, export or email.
- The artist earns at the sale. Copy must not say "paid when claimed" or "earned on claim".
- Payouts are quarterly. A sale becomes payable 30 days after purchase (`payableFrom`).
- Artists see the **number** of returns. They never see deductions, clawbacks, negative balances or
  money taken back.
- Staff and brand admins/employees see everything as before.

## Field changes for an artist login (absent, not null; hide the UI)

| Endpoint | Change |
|---|---|
| `GET /admin/dashboard` | `products.inventory[]`: no `claimed`, `committed`. No `provenance` section. No `content.unlocksThisPeriod`. New `returns.count`. `finance.royalties` counts sale royalties only. |
| `GET /admin/products/:id` | No `performance.claimed` or `unclaimed`. Units have no `claimedStatus`, `owner*`, `tagLifecycleState` or `lastTapCounter`. A `claimedStatus` filter returns 400. |
| SKU list, detail and summary | No `claimedStatus`; no `byClaimedStatus`. The `claimedStatus` and `hasOwner` filters return 400. Editing `flagged` returns 403. |
| Artist drop content and rewards | No `holders`, no `unlockedCount`. The 409 for a claimed unit has a generic message; show it as is. |
| `GET /admin/finance/balances` | No `reversed`. `outstanding` is never below 0. New `returns` (count). |
| `GET /admin/finance/royalty-entries` | Sale entries only. No `skuId` or `claimId`. Status `RETURNED` for a returned sale. New `saleAt`, `payableFrom`. Entry detail `adjustments` is always `[]`. |
| `GET /admin/finance/payouts` | New `periodLabel` (`2026-Q3`), `periodStart`, `periodEnd`. |

## Staff (finance admin) changes

- `POST /admin/finance/payouts/schedule` takes `quarter` (`YYYY-Qn`) and returns
  `{ period, scheduled, skipped }`. A quarter that has not ended returns 400 `FINANCE_INVALID_PERIOD`.
  Add a quarter picker and a dry-run preview.
- Royalty entries and payouts show `saleAt`, `payableFrom` and `periodLabel`.

## Copy

- Earnings screen: "You earn your share when an item sells. Sales are paid out every quarter, once
  their 30-day return window has closed."
- Returned sale label: "Returned".
- Do not mention claims anywhere on artist earnings screens.
