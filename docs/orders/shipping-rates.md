# Shipping rates and warehouses

How HitBox decides what shipping a line costs, and the staff API that sets it up.

> Part of [multi-item orders](multi-item-orders.md) (phase 2). Shipping is worked out **per
> order line**, added **on top of** the tax-inclusive price, and **frozen on the line** when the
> order is placed.

---

## 1. How shipping is charged

When an order is placed (and in the checkout quote), each line is priced on its own:

1. **Warehouse.** The line ships from one warehouse, chosen once for the order:
   the organization's own **default** warehouse, else the platform's default, else any active
   warehouse the organization may use. None configured: the line has no warehouse.
2. **Rate.** From the market's active rates, the **most specific** one that applies:

   | Priority | Rate aimed at | Matches |
   |---|---|---|
   | 1 (best) | one drop (`productId`) | that drop only |
   | 2 | a category | every drop whose `category` equals it, ignoring case and spaces |
   | 3 | nothing (market-wide) | every drop in the market |

   Within the same level a rate **tied to this line's warehouse** beats one for any warehouse,
   then the **higher `priority`**, then the lower id (so the answer never changes between runs).
   A rate tied to a *different* warehouse never applies.
3. **Amount.** `amount` once per line, or `amount × quantity` when `perUnit` is true.
   **No matching rate means shipping is free for that line.** A rate of `0.00` is a way to make
   one drop or category free while a broader rate charges for everything else.

```text
line subtotal  = unit price × quantity        (tax already inside it)
line shipping  = from the rate above          (added on top, not taxed)
line total     = subtotal + shipping − discount
order total    = Σ line totals                (what the single card charge is)
```

Two lines of one order are charged independently: a poster and a figure in the same basket pay
their own category's rate, each from their own rate row.

### Frozen on the line

The amount, the rate id, the carrier name, the warehouse and whether it was per unit are copied
onto the order line (`OrderLine.shippingAmount`, `warehouseId`, and `snapshot.shipping`). Editing,
deactivating or deleting a rate afterwards **never changes an order already placed**, its invoice or
its refunds. The same is true of tax: see [multi-item-orders.md](multi-item-orders.md#tax-and-shipping-are-frozen-at-checkout).

### Tax on shipping

Shipping is treated as **untaxed**: it adds to the total and to the invoice but not to the tax. If
shipping must carry GST or sales tax, that is a separate change (a tax rate for a shipping service
code); it is not built.

---

## 2. The staff API

Base path: `/api/v1/admin/orders/shipping`. Every route needs a signed-in HitBox staff member
with **platform-wide** (global) scope: `order:read` for reading, `order:manage` for changing.
A brand's staff cannot reach them, because a rate decides what every buyer is charged.
Every change is written to the audit log with the before and after values.

### Warehouses

| Method | Path | Purpose |
|---|---|---|
| GET | `/warehouses` | List. `?organizationId=`, `?includeInactive=true` |
| POST | `/warehouses` | Create |
| PATCH | `/warehouses/:id` | Change name, country, default or active |
| DELETE | `/warehouses/:id` | Archive (soft delete, `204`). Refused with `409 ORDERS_WAREHOUSE_HAS_RATES` while active rates are tied to it: those rates would never apply |

```jsonc
// POST /warehouses
{
  "name": "Bengaluru",
  "code": "blr-01",              // letters, digits, - and _; stored upper-case; unique forever
  "countryCode": "in",           // ISO alpha-2; stored upper-case
  "organizationId": "…",         // omit for a platform warehouse
  "isDefault": true              // optional, default false
}
```

**A warehouse belongs to a country, and only ships for markets that cover it.** A market is a set of
countries (`MarketCountry`). So a Kolkata (`IN`) warehouse can serve the India market but never a US one:

- `POST /rates` with a `warehouseId` is refused with `400 ORDERS_WAREHOUSE_COUNTRY_MISMATCH` when the
  warehouse's country is not one of the rate's market's countries (the error lists both).
- `PATCH /warehouses/:id` with a new `countryCode` is refused with `409 ORDERS_WAREHOUSE_COUNTRY_MISMATCH`
  while rates in a market that does not cover the new country are tied to it.
- `GET /warehouses?marketId=` lists only the warehouses that can serve that market: use it for the
  warehouse dropdown of the rate form.
- At checkout and in quotes, the line's warehouse is chosen only among active warehouses in one of the
  order market's countries (the organization's own first, then the platform's; a default first). With none,
  rates tied to a warehouse do not apply; rates with no warehouse still do. Rates created before this rule
  that tie a warehouse to the wrong market are therefore harmless, but find and archive or retarget them.

Making a warehouse the default clears the default on the organization's (or the platform's) other
warehouses in the same transaction: there is at most one default each. An archived warehouse keeps
its code, which cannot be reused.

### Shipping rates

| Method | Path | Purpose |
|---|---|---|
| GET | `/rates` | List. `?marketId=`, `?warehouseId=`, `?productId=`, `?includeInactive=true` |
| POST | `/rates` | Create |
| PATCH | `/rates/:id` | Change provider, amount, per-unit, priority or active |
| DELETE | `/rates/:id` | Archive (`204`) |
| DELETE | `/rates/:id?permanent=true` | Delete **for good** a rate that never priced an order (`204`). A rate that did gets `409 ORDERS_SHIPPING_RATE_IN_USE`: archive it instead. An archived rate can be deleted this way too |

```jsonc
// POST /rates
{
  "marketId": "…",               // required: the rate is in this market's currency
  "warehouseId": "…",            // optional: only for lines shipping from this warehouse
  "providerName": "Delhivery",   // shown on the order
  "productId": "…",              // optional: this drop only ...
  "category": "POSTER",          // ... or this category. Never both. Neither = market-wide
  "amount": "60.00",             // tax included, at most 2 decimals; "0.00" = free
  "perUnit": false,              // true: charged per unit of the line
  "priority": 0                  // -1000..1000, higher wins a tie
}
```

A rate **cannot be retargeted**: to change its market, drop, category or warehouse, archive it and
create a new one. `PATCH` changes only `providerName`, `amount`, `perUnit`, `priority` and `isActive`.

### Errors

| Status | Code | When |
|---|---|---|
| 401 / 403 | | Not signed in, or not platform-wide staff with the permission |
| 404 | `ORDERS_WAREHOUSE_NOT_FOUND` | No such warehouse (or archived) |
| 404 | `ORDERS_SHIPPING_RATE_NOT_FOUND` | No such rate (or archived) |
| 404 | `ORDERS_SHIPPING_REFERENCE_NOT_FOUND` | A market, drop, warehouse or organization named in the body does not exist |
| 409 | `ORDERS_WAREHOUSE_CODE_TAKEN` | Another warehouse (archived ones included) has that code |
| 422 | `VALIDATION_ERROR` | Bad field, a rate aimed at both a drop and a category, an unknown field, an empty `PATCH` |

---

## 3. What the buyer sees

- `POST /checkout/quote` returns each line's `shippingAmount` and `lineTotal`, and the basket's
  `totals.shippingAmount` and `totals.totalAmount`
  ([payments-api.md](../mobile-app/payments-api.md#buying-several-items-in-one-order)).
- The order detail returns each line's frozen `shippingAmount` and `shippingProvider`, and the order
  `totals` ([orders-api.md](../mobile-app/orders-api.md)).
- The invoice prints each line's shipping as its own line (`Shipping: <product>`), untaxed.

## 4. Limits

- **No weight, size or zone rules.** A rate is a fixed amount per line or per unit. Weight-based and
  destination-based pricing need product weight and zone data this system does not hold.
- **No carrier integration.** `providerName` is a label; no rates are fetched from a carrier and no
  labels are printed.
- **One warehouse per order.** Every line of an order uses the same warehouse; splitting a basket
  across warehouses is not built.
- **The shipping address does not change the rate.** Rates are per market, not per destination.
- **No admin screen yet.** The console has no page for these routes; they are API only.
