# Multi-item orders

One order can hold several lines, and one payment pays for all of them. This is
the design, what is built, what is switched off, and how to roll it out.

> **Status.** Phases 1 and 2 are built: schema, checkout, stock holds, Stripe, cart,
> **per-line tax and shipping frozen at checkout, warehouses and shipping rates (with a staff
> API), and invoices built from the frozen lines**. Multi-item checkout is **off by default**
> (`MULTI_ITEM_CHECKOUT_ENABLED=false`) because packing, shipping and the NFC claim
> still work one unit per order. Line-level refunds (phase 3), per-unit fulfilment, claims,
> royalties and dashboards (phase 4) and the mobile app (phase 5) are **not built yet**. Do not
> switch the flag on before phase 4 is deployed, or a multi-unit order can be paid for and not shipped.

---

## 1. The model

```text
Order            one purchase, one payment, one invoice. Carries the totals.
 ├─ OrderLine    one product on the order. Priced, held and (later) taxed,
 │               shipped and refunded on its own.
 │   ├─ InventoryReservation   one per unit while the order is paying
 │   └─ OrderLineUnit          one per unit once it is paid (packing and claim are per unit)
 ├─ OrderAddress, OrderStatusHistory, OrderShipment   (per order, unchanged)
 └─ PaymentTransaction         ONE per order: the single PaymentIntent
```

`OrderLine` stores, as a snapshot taken when the order was placed: `productId`,
`variantId`, `quantity`, `unitPrice`, `subtotal`, `taxRate`, `taxAmount`, `hsnCode`,
`shippingAmount`, `discountAmount`, `lineTotal`, `refundedAmount`, `warehouseId` and a
`snapshot` JSON. Prices are **tax-inclusive**, so the tax is *inside* `subtotal`:

```text
lineTotal  = subtotal + shippingAmount − discountAmount
subtotal   = unitPrice × quantity               (tax included)
Order.amount          = Σ lineTotal             (what the card is charged)
Order.subtotalAmount  = Σ subtotal
Order.taxAmount, shippingAmount, discountAmount = Σ of the lines
Order.refundedAmount  = Σ of processed refunds  (never above amount)
```

Tax and shipping are filled in at checkout (see [below](#tax-and-shipping-are-frozen-at-checkout)).
`discountAmount` is always `0`: there is no discount engine, only the column.

The old single-item columns on `Order` (`productId`, `variantId`, `skuId`, `quantity`,
`unitPrice`) **stay**. For a new order they mirror the first line (`quantity` is the
total number of units), and `skuId` is set only when the order has exactly one unit.
They are deprecated: read `OrderLine` and `OrderLineUnit` instead. They are removed
in a later release, once nothing reads them.

### New columns and tables

| Where | What |
|---|---|
| `OrderLine` (new) | The lines above. Unique `(orderId, position)` |
| `OrderLineUnit` (new) | One row per paid unit: `orderLineId`, `skuId`, `reservationId` (unique), `unitAssignedAt/By`, `claimId`, `claimedAt` |
| `Order` | `subtotalAmount`, `taxAmount`, `shippingAmount`, `discountAmount`, `refundedAmount`, `checkoutKey` (basket fingerprint), `clientRequestKey` (unique per buyer) |
| `InventoryReservation` | `orderLineId` |
| `CartItem` | `quantity` (default 1) |
| `Warehouse` (new, phase 2) | A place orders ship from. Per organization or platform-wide; one default each |
| `ShippingRate` (new, phase 2) | What shipping costs, per market, aimed at a drop, a category or the whole market |
| `OrderLine.warehouseId` | The warehouse the line ships from (foreign key since phase 2) |

---

## 2. Checkout, stock and payment

### One order, one PaymentIntent

`POST /checkout` takes `items` (one or more lines) or the old single-product body,
which is read as one line. It places **one** order and creates **one** `PaymentTransaction`
and **one** Stripe PaymentIntent for the order's grand total. The Stripe idempotency
key is `order:<orderId>:attempt:1`, so any retry returns the same PaymentIntent.

Rules checked before anything is written:

| Rule | Error |
|---|---|
| Every drop is on sale | `ORDERS_NOT_PURCHASABLE` (with `details.productId`) |
| All lines belong to **one organization**, because one charge goes to one gateway account | `ORDERS_MIXED_ORGANIZATIONS` (400) |
| All lines are priced in **one market**, so the order has one currency. The market is chosen from the markets every line is sold in | `ORDERS_NO_PRICE` |
| At most 10 lines, at most 5 units per line | `422 VALIDATION_ERROR` |
| Multi-item is switched on (more than one line or unit) | `PAYMENTS_MULTI_ITEM_DISABLED` (400) |

### Stock: all or nothing, no overselling

`OrderWriteRepository.placeOrder` writes the order, its lines and **every** hold in one
transaction. A line that cannot be fully held throws `ORDERS_OUT_OF_STOCK`
(`details`: `productId`, `variantId`, `requested`, `available`), which rolls back the
order, all lines and every hold made so far: there is never a partly reserved order.

Units are selected per line with

```sql
SELECT … FROM "Sku" s WHERE <available> ORDER BY s."serialNumber"
LIMIT <quantity> FOR UPDATE OF s SKIP LOCKED
```

- `FOR UPDATE` locks the chosen units until the transaction ends, so a rival checkout
  cannot take them.
- `SKIP LOCKED` means a rival **skips** units we hold instead of waiting. Two baskets
  can never deadlock on each other, and two buyers of the last units of a drop are
  handed different units, or one is told it is sold out.
- Lines are processed in a fixed order (drop id, then variant id), and each line's holds
  are written before the next line is selected, so two lines of the same drop never pick
  the same unit.
- After the holds are written, a check confirms no unit has more than one live hold.

`markPaid` (settlement) locks **every** held unit in id order (so two settlements cannot
deadlock), checks none now belongs to another order, then commits all holds together and
creates one `OrderLineUnit` per unit. If any unit was taken, **nothing** is committed and
all of this order's holds are released: the payment is parked for review (see below).
A hold that expired is still honoured when nobody took the unit, as before.

Release paths act on the whole order: a failed or cancelled payment (`markFailed`), a
buyer's or admin's cancel (`cancelUnpaid`), the sweep and the expiry job all release every
hold of the order. A refund releases the order's units (phase 3 makes this per line).

### Idempotency and duplicate orders

| Mechanism | What it prevents |
|---|---|
| Basket fingerprint (`Order.checkoutKey`: sorted lines and market) | A retried checkout (lost response, double tap) with the same basket returns the open order instead of holding a second set of units |
| Optional `Idempotency-Key` header (`Order.clientRequestKey`, unique per buyer) | A replay of the same key returns the same order whatever its state. The same key with a different basket is `409 ORDERS_CHECKOUT_KEY_REUSED`. A race is decided by the unique index |
| `order:<id>:attempt:1` Stripe idempotency key | A second PaymentIntent for the same order |
| `PaymentWebhookEvent` primary key (Stripe event id) | A redelivered webhook being processed twice |
| Guarded status transitions (`updateMany` with the status in the `WHERE`) | A second settlement posting revenue twice |

### Stripe events

| Event | Effect |
|---|---|
| `payment_intent.succeeded`, `charge.succeeded` | Settle: order PAID, every unit committed, revenue booked, invoice issued |
| `payment_intent.payment_failed`, `charge.failed` | Order CANCELLED, every hold released |
| `payment_intent.canceled` (new) | Same as a failure, with the cancellation reason recorded |

**Amount check on settlement (new).** One PaymentIntent pays the whole order, so before an
order is marked paid the amount the provider took (`amount_received`, `amount_captured` or
`amount`, in minor units) must equal the order's total, the currency must match, and the
order's total must still equal what the payment was created for. On a mismatch the
payment is moved to `needsReview` with the reason and an audit entry, and **nothing** is
committed, posted to finance or announced. If the event carries no amount, the provider-amount
check is skipped.

---

## Tax and shipping are frozen at checkout

When the order is placed, **each line** gets its own tax and shipping, copied onto the line:

| On the line | From | Frozen as |
|---|---|---|
| `taxRate`, `taxAmount`, `hsnCode` | the tax module's quoter, at the billing address's country and state (or the currency's fallback country), on the line's whole price | columns, plus `snapshot.tax` (tax type and the id of the rule used) |
| `shippingAmount`, `warehouseId` | the market's [shipping rate](shipping-rates.md) for that line | columns, plus `snapshot.shipping` (rate id, carrier, warehouse, per-unit flag, rate amount) |

The order's `subtotalAmount`, `taxAmount` and `shippingAmount` are the sums of the lines, and
`amount` (the single charge) is `Σ (subtotal + shipping)`. **Tax is inside the price, so it never
changes the total; shipping is on top of it.**

Because the lines hold their own copy, **a later change to a drop's price, a tax rate, an HSN code
or a shipping rate cannot alter an order that was already placed**, its invoice, or a refund against it.
A line placed when no tax rate was configured stores a zero rate and no rule id; its invoice then
resolves the rate when it is issued (and refuses if there still is none), as before.

The quote (`POST /checkout/quote`) shows the same per-line tax and shipping, so quote, charge and
invoice agree.

---

## 3. Cart

`CartItem` has a `quantity`. `POST /cart` accepts `quantity` (default 1);
adding something already in the cart changes nothing; `PATCH /cart/:itemId { quantity }`
changes it. `GET /cart` returns `checkoutItems`, the purchasable rows as a ready `items`
array for `POST /checkout`, so the app pays for the whole cart in one order. Paying
removes only the paid lines' cart rows.

---

## 4. Invoice and cost of goods

- **Invoice.** `InvoiceService.issueForOrder` builds **one invoice with one line per order
  line**, each taxed at the rate and HSN code **frozen on that line at checkout** (the rate is not
  looked up again, so a later rule change cannot alter it). Each line's shipping is printed as its own
  line, `Shipping: <product>`, untaxed. The invoice header's tax type and the audit entry follow the
  first line. A line with no tax snapshot has its rate resolved at issue time, as before, and the
  invoice is refused if none is configured. The invoice total equals the order amount; if it ever
  differs, an error is logged and the invoice is still issued (a statutory invoice must not be
  blocked). A legacy order with no line rows falls back to one line from the old columns. There is no
  discount line: discounts are not supported.
- **Cost of goods.** For an order with more than one line, the revenue snapshot sums each
  line's cost (that line's drop, in the order's market) instead of costing the whole order as
  the first product. Royalty accrual is still per order and still keyed on the first line's
  artist: it moves to per line in phase 4.

---

## 5. Rolling it out

1. **Apply the migrations** `20261204100000_order_lines` and `20261204110000_shipping_and_warehouses`
   (in `packages/shared/database/prisma/migrations`, `pnpm db:deploy`). The second only creates the
   `Warehouse` and `ShippingRate` tables and the line's warehouse link.
   The first creates the tables and columns, then **backfills** one `OrderLine`
   (and one `OrderLineUnit` where the order owns a unit) per existing order, links existing
   holds to their line, and carries already-processed refunds onto `refundedAmount`.
   Both were generated with `prisma migrate diff` and have **not** been run against a database
   here. Rehearse it on a scratch database or a Neon branch first and check: one line per
   order, `Order.subtotalAmount = amount`, and line totals equal order amounts.
   Backfilled rows have a `NULL` `publicCode`.
2. **Deploy the backend** with the flag off. Existing app builds are unaffected: a single
   line of one unit works exactly as before (old body shape, old response fields).
3. **Set up shipping** (optional): create a warehouse and rates through the
   [staff API](shipping-rates.md). With none, every line ships free.
4. **Deploy phases 3 and 4**, then set `MULTI_ITEM_CHECKOUT_ENABLED=true`.
5. Ship the app update (phase 5).

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `MULTI_ITEM_CHECKOUT_ENABLED` | `false` | Allow more than one line or unit in one order |
| `INVENTORY_HOLD_SECONDS` | `900` | How long all of an order's units are held while paying |

---

## 6. Not built yet

| Phase | Missing |
|---|---|
| 2 (rest) | An admin **screen** for warehouses and rates (the API exists); tax on shipping; discounts; weight- or zone-based rates; carrier integration |
| 3 | Line-level refunds: `RefundRequest.orderLineId`, per-line and per-order refundable balances with an atomic cap, aggregate sync with Stripe refunds, partial-order refund status |
| 4 | Packing a unit at a time (`/orders/:id/units`), shipping only when every unit is assigned, NFC claim and delivery per unit, royalty accrual per line, dashboard and artist-insights queries reading `OrderLine` |
| 5 | The mobile app: cart checkout with `items`, per-line display, resume, per-line refund |
| – | A real-Postgres concurrency test for `placeOrder`/`markPaid` (the suite uses a faked database) |
