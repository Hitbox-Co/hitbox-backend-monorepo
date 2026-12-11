# Multi-item orders

One order can hold several lines, and one payment pays for all of them. This is
the design, what is built, what is switched off, and how to roll it out.

> **Status.** Phases 1 to 4 are built: schema, checkout, stock holds, Stripe, cart, per-line tax and
> shipping frozen at checkout, warehouses and shipping rates (with a staff API), invoices built from the
> frozen lines, line-level refunds with atomic balances and Stripe sync, **and per-unit packing, NFC claim,
> royalty and dashboard reporting**. Multi-item checkout is still **off by default**
> (`MULTI_ITEM_CHECKOUT_ENABLED=false`): turn it on only after the three migrations are applied and this
> backend is deployed. The mobile app (phase 5) is **not built yet**.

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
| `RefundRequest` | `orderLineId` (the line it is against) and `quantity` (units it takes back) |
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

## Refunds are per order line

A refund is always against **one line** of the order, optionally for some of its units. An order can
carry several refunds, one per line at a time, and a line can be refunded in several parts.

```json
POST /api/v1/refunds
{
  "orderId": "8c1e…",
  "orderLineId": "5d0b…",      // required when the order has several lines; omit for a single-line order
  "quantity": 1,               // optional: how many of the line's units come back (1 to 5)
  "amount": "400.00",          // optional: defaults to what is left on the line
  "reasonCode": "DEFECTIVE_ITEM", "reason": "…", "physicalReturnRequired": true
}
```

**Balances.** `OrderLine.refundedAmount` and `Order.refundedAmount` are the money actually given back.
A refund may ask for at most `min(line total − line refunded, order amount − order refunded)`, so a line
can never be refunded past what it cost, and the order never past what was captured. The checks run at
request time (for a clear error) **and again, atomically, when the refund is executed**: the amount is
claimed from both balances in one transaction *before* any money moves, with
`UPDATE … SET refundedAmount = refundedAmount + x WHERE refundedAmount + x <= total`, so two refunds racing
for the last of a balance cannot both be paid.

**Executing a refund** (`process`), in order:

1. Claim the balance (above). If the line or the order would be exceeded: `400 PAYMENTS_AMOUNT_EXCEEDS_CAPTURE`,
   nothing is sent to Stripe.
2. Ask Stripe to refund that amount against the order's single charge. The idempotency key is
   `refund:<refundRequestId>`, so a retry cannot send the money twice. If Stripe refuses, the claim is given
   back and the refund stays `APPROVED` to try again.
3. Mark the refund `PROCESSED`. If a second operator got there first, this attempt gives back its claim.
4. Take back the units: revoke the claim of each unit this refund covers, quarantining a damaged tag.
5. Update the order: it becomes `REFUNDED` **only when everything charged has been refunded**; otherwise it
   keeps its status and shows the refunded amount. The units that came back are released to stock.
6. Book the refund in the finance ledger, for this refund's own amount.
7. Reverse the artist's royalty: the whole order's when it is now fully refunded, otherwise only the royalty
   of the units this refund took back (section 4b). A goodwill refund of part of the price takes back no unit,
   so it leaves the royalty alone.

**Which units come back.** The number named in `quantity`; otherwise every remaining unit of the line when the
line is refunded in full or a return was confirmed; otherwise none: a goodwill refund of part of the price
leaves the buyer with the item and its claim. Units are taken oldest first, and ones an earlier refund already
released are skipped. A unit is released to stock only if it never shipped or its return was confirmed (and
its tag step succeeded).

**Stripe stays in sync.** The order's single payment is refunded in as many parts as there are refunds. A
`refund.updated` / `refund.failed` event updates the refund's provider status as before. A **paid refund that
Stripe then fails or cancels gave the buyer nothing**, so its amount is taken out of the line's and the order's
refunded total and is refundable again; if Stripe reverses the failure, it is counted again. It is still
flagged, audited and published (`payments.refund.failed`) for a person to look at; the claim revocation and any
royalty reversal are not undone automatically. (This changes the earlier rule, under which a failed refund still
counted against the refundable balance.)

**Order status.** Only `REFUNDED` when `refundedAmount >= amount`. A lost dispute still refunds the **whole
order** (every line in full) as before.

**What the app sees.** The order detail's `lines[]` each carry `refundedAmount`, `refundable`, `canRequestRefund`
and `refundBlockedReason`; `refunds[]` each carry `orderLineId` and `quantity`. One refund open on a line blocks
that line only.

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
- **Cost of goods.** The revenue snapshot of an order with more than one line sums each line's cost
  (that line's drop, in the order's market). Royalty no longer uses that whole-order figure: it is
  accrued per unit (next section).

---

## 4b. Packing, claims, royalty and reports are per unit

An order of three units is packed three times, claimed three times and earns three royalties.

- **Packing.** Each live unit (`OrderLineUnit` whose hold is still `COMMITTED`) is matched to a scanned item
  on its own. A scan goes to the first unit still waiting that the item fits (same drop; same variant when the
  line has one), or to the unit named by `unitId`. The order stays `PAID` while any unit is waiting; when the
  last one is scanned it gets `unitAssignedAt` and moves `PAID -> PROCESSING`. **Shipping needs that**: the
  shipment endpoint still refuses with `ORDERS_UNIT_NOT_ASSIGNED` until every unit is assigned. The packing
  state shows `unitsTotal`, `unitsAssigned` and every line with its units. See
  [order-unit-assignment-api.md](order-unit-assignment-api.md). `Order.skuId` keeps mirroring the first unit.
- **Claim.** A tap on a tag links the claim to that unit (`OrderLineUnit.claimId`); the order keeps the first
  claim in `Order.claimId`. A unit that went back into stock after a refund keeps its old row, so the live
  unit is the one whose hold was not released. A claim still marks a `SHIPPED` order `DELIVERED`: the order
  has one parcel, so one tag in it proves the parcel arrived.
- **Royalty.** Accrued at the **sale** for every unit sold (since December 2026; before, only when the unit was
  claimed), on **that unit's line**: the line's unit price (tax included,
  shipping excluded), that drop's cost of goods in the order's market, the artist, collection and organization
  of that drop, quantity 1. Other lines of the order, and shipping, never enter it. An order from before unit
  rows existed falls back to the old whole-order figure.
- **Refunds and royalty.** A refund that takes units back reverses the royalty accrued against exactly those
  units (`orderLineUnitIds`, falling back to `skuIds`); a full refund or a lost dispute still reverses the whole
  order's. After the royalty was paid, the reversal is a deduction from the artist's next quarterly payout.
- **Reports.** The dashboard's inventory "sold" counts units of paid orders, and the artist insights (sales,
  trend, top drops, revenue by drop and artist) read `OrderLine`: `units` is the sum of line quantities,
  `orders` counts distinct orders, revenue is the line total. A mixed order is therefore split between the
  artists whose drops it holds. Order-level reports (order counts, gross revenue, markets) still read the
  `Order` and are unchanged.

---

## 5. Rolling it out

1. **Apply the migrations** `20261204100000_order_lines`, `20261204110000_shipping_and_warehouses` and
   `20261204120000_refund_order_lines` (in `packages/shared/database/prisma/migrations`, `pnpm db:deploy`).
   The second only creates the `Warehouse` and `ShippingRate` tables and the line's warehouse link. The third
   adds `RefundRequest.orderLineId` and `quantity`, points every existing refund at its order's only line, and
   **recomputes the refunded balances** from the refunds themselves, counting only refunds the provider has not
   failed or cancelled.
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
4. **Deploy phase 4**, then set `MULTI_ITEM_CHECKOUT_ENABLED=true`.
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
| 3 (rest) | Choosing *which* unit came back is by creation order, not by scanning the returned tag. An admin refund screen for lines. No real-Postgres test of the guarded balance SQL |
| 4 (rest) | A refund that releases a still-unscanned unit of an order whose other units are all scanned leaves the order `PAID` (it never flips to `PROCESSING`); scan again or fix by hand. A partial-price refund takes back no unit and no royalty, so the artist keeps the full royalty on it. Orders that contain lines from several organizations are rejected at checkout, so the per-organization split of a mixed order is not a case. The packing, claim, royalty and report SQL has only run against faked databases |
| 5 | The mobile app: cart checkout with `items`, per-line display, resume, per-line refund |
| – | A real-Postgres concurrency test for `placeOrder`/`markPaid` (the suite uses a faked database) |
