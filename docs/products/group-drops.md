# Group drops (boxes)

A **group drop**, or **box**, is one drop made of other drops. For example, a "Starter box" holds 1 T-shirt and 1 key-chain. The buyer buys the box as one item. Behind the scenes, each box sold takes one real, serialized unit from each part's own stock.

| Question | Answer |
| --- | --- |
| Who creates a box? | HitBox admins only (`drop:manage` at global scope). Artists cannot. |
| Does a box have its own content? | No. A buyer gets each part's content through the part units they own. Adding drop content to a box is refused (`DROP_CONTENT_GROUP_HAS_NO_CONTENT`). |
| Does a box have its own units, variants or drop type? | No. Minting on a box is refused (`SKUS_GROUP_HAS_NO_UNITS`). A box cannot get a drop type, so it cannot have variants. |
| Where do the units come from? | The parts' own stock, shared with the parts being sold on their own. |
| What does a box cost? | Its own price per market (`DropPrice`, like any drop). It is not the sum of its parts. |
| How many can be sold? | `totalSupply` on the box is the number of boxes. Each part is also limited by its own free units. |
| Sizes? | When a part has variants (a T-shirt in M / L), the buyer picks one at checkout or when adding to the cart. |
| Review? | The normal flow: DRAFT → submit → owner approval → APPROVED → publish. A box takes its organization and artist from its parts, so the artist or brand approves a box made of their items. |

Code: `packages/products` (box admin), `packages/orders` (checkout, cart, price split), `packages/payments` (quote). Migration: `20261217100000_group_drops`.

---

## 1. Data model

| Table / column | What it holds |
| --- | --- |
| `Drop.kind` | `SINGLE` (default; every existing drop) or `GROUP` (a box). |
| `DropGroupItem` | One row per part: `groupId` (the box), `childId` (the part drop), `quantity` (units of it in one box, 1–5), `position`. Unique `(groupId, childId)`. |
| `OrderLine.groupDropId` | Set when the line is one part of a box: the box. `productId` on the line is the **part**. |
| `OrderLine.groupKey` | One uuid per box entry in an order, shared by all part lines of that box. Lines with the same key are drawn together. |
| `OrderLine.groupQuantity` | How many boxes that entry is. |
| `CartItem.parts` / `partsKey` | The variant picked for each part, and its canonical form. The same box in two sizes is two cart rows. |

The box's own `organizationId` and `artistId` are copied from its parts whenever the parts change:
- `organizationId` is the organization all parts share. Parts from two organizations are refused, because one order is paid to one organization.
- `artistId` is the artist all parts share, or null when the parts are by different artists.

---

## 2. Admin API

All routes are under `/api/v1/admin/products`. Writes need `drop:manage` at global scope, the same as every catalog write. Reads need `drop:read`.

### `POST /groups`: create a box

The body is the create-drop body without `skus`, `dropType`, `collectionId`, `artistId` and `organizationId`, plus `parts`:

```json
{
  "name": "Starter box",
  "description": "A tee and a key-chain.",
  "totalSupply": 100,
  "prices": [{ "marketCode": "IN", "amount": "1499.00" }],
  "images": [{ "assetId": "…", "isPrimary": true }],
  "parts": [
    { "dropId": "<T-shirt drop id>", "quantity": 1 },
    { "dropId": "<key-chain drop id>", "quantity": 1 }
  ]
}
```

Rules for `parts`:
- 1–10 parts, with at least 2 units in total. A single part with `quantity: 2` is allowed.
- Each drop may appear only once; use `quantity` for more units of it.
- A part must exist, be active and not archived, and be a normal drop. A box inside a box is refused.

The response is the same `Product` shape as `POST /admin/products`, with `kind: "GROUP"` and `parts`.

### `GET /:id/parts`

Lists the box's parts in order. Each part has its active variants:

```json
[
  { "dropId": "…", "name": "Tee", "quantity": 1, "image": "https://…", "variantMode": "REQUIRED",
    "variants": [{ "id": "…", "variantCode": "…-M", "label": "M", "options": [ … ] }] },
  { "dropId": "…", "name": "Key-chain", "quantity": 1, "image": null, "variantMode": null, "variants": [] }
]
```

### `PUT /:id/parts`

The body is `{ "parts": [ … ] }`, with the same rules as above. It replaces the whole contents and re-derives the organization and artist.

It is only allowed while the box is **DRAFT or REJECTED**, the same gate as variants. The owner approves a box together with its contents.

### Everything else is the normal drop API
- `PATCH /:id`: name, description, `totalSupply`, release window and so on. `organizationId`, `artistId`, `collectionId` and `dropType` are refused on a box (`PRODUCTS_NOT_FOR_GROUP`).
- `PUT /:id/prices` and `PUT /:id/images` work as for any drop.
- `POST /:id/publish` checks, for a box:
  - the box has parts
  - `totalSupply` is greater than 0
  - every part is active, not archived and has minted units

  These checks replace the usual "units minted" check.
- `GET /:id`, the detail screen, adds `boxes: { sold, held, remaining }`.

### Public catalog
`GET /api/v1/products/:id` and `/code/:groupCode` return `kind` and `parts` on every drop. `parts` is empty for a normal drop. The app uses `parts[].variants` to show a size picker for each part.

### Other responses that carry `kind`
`kind` is `"SINGLE"` or `"GROUP"`, so a screen can tell a box apart without another call:

| Endpoint | Where |
| --- | --- |
| `GET /api/v1/admin/dashboard/products` | On every row, e.g. for a "Box" badge in the dashboard drop list. |
| `GET /api/v1/artist/drops/:id/content` | On `drop`. The buyer drop-content answers carry it on `drop` too. For a box, hide "Add content": creating it is refused with `DROP_CONTENT_GROUP_HAS_NO_CONTENT`. |

---

## 3. Buying a box

### Checkout and quote body
A box is one `items[]` line. `quantity` is the number of boxes. `parts` carries the variant picked for each part that has variants:

```json
{
  "items": [
    { "productId": "<box id>", "quantity": 1,
      "parts": [{ "productId": "<T-shirt drop id>", "variantId": "<size M id>" }] }
  ],
  "termsAccepted": true
}
```

A box can sit in a basket next to normal drops. The usual basket rules still apply: one organization and one market.

### What the order looks like
One box entry becomes **one order line per part**:

| Line | productId | variant | quantity | groupDropId | groupKey | groupQuantity |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | T-shirt | M | 1 | box | k1 | 1 |
| 2 | Key-chain | – | 1 | box | k1 | 1 |

Because each part is a real line, everything downstream works per part with no special cases:
- **Unit holds.** `FOR UPDATE SKIP LOCKED` picks units from the part's own stock, with the picked variant.
- **Payment.** One charge covers the whole order.
- **Tax.** Each part line is taxed with its own drop's rate and HSN code.
- **Fulfilment.** Packing and NFC claims work per unit.
- **Royalties.** Each part's artist earns on the part's share.
- **Refunds and invoices.** Both work per line.

The order and admin APIs return `group: { dropId, name, key, quantity }` on each line, or null, so screens can draw one "Starter box ×1" row with its parts underneath.

### How the box price is split
The box price is shared across its parts in proportion to each part's own price in the same market (unit price × units in the box). The rules:
- A part with no price in that market counts at the average unit price of the priced parts. When no part is priced, every unit counts the same.
- Everything is worked out in integer minor units, using the largest remainder, so the shares add up **exactly** to the box price.
- A part with several units in the box gets a share that divides evenly by its units, so `unitPrice × quantity` is exact on its line. If that is impossible anywhere, the leftover minor unit goes on the first part: its `subtotal` is exact and its `unitPrice` is rounded.

Example: a box at ₹900, holding a T-shirt priced at ₹800 and a key-chain at ₹200, splits into ₹720 for the T-shirt and ₹180 for the key-chain.

The split is frozen in each line's `snapshot.group`: `{ dropId, name, boxPrice, boxes, share }`. Code: `packages/orders/src/domain/group-price.ts`.

### Shipping
A box ships as one parcel:
- The shipping rate is resolved for the **box** drop (its id, then its category, then the market default).
- That rate is charged for the number of boxes, on the box's first part line.
- The other part lines ship free.

### Discounts
Part lines are matched as the **box**: its id, collection, artist and category. So a coupon aimed at the box applies to it. The discount is then split across the part lines like any other line.

### The box cap
Inside the checkout transaction:
1. The box's `Drop` row is locked (`FOR UPDATE`), so two checkouts of the same box are counted one after the other.
2. Boxes taken are counted. A box counts when its order is paid and not cancelled or refunded (PAID, PROCESSING, SHIPPED, DELIVERED), or unpaid with a live hold.
3. If `taken + asked > totalSupply`, the order fails with `ORDERS_OUT_OF_STOCK`, with `details.productId` set to the box.

After that, each part's units are held as usual. If any part is short, the whole order rolls back. No partial box is ever held.

### Quote
`POST /checkout/quote` returns a box as one line, priced at the box price with the box's shipping. Its fields:
- `parts`: the split per part.
- `taxAmount`: the sum of each part's own tax on its share.
- `taxRate`: the shared rate when all parts have the same rate; otherwise the effective rate.
- `availability`: `IN_STOCK` only when the box cap and every part's free units cover the boxes asked for. `availableUnits` counts boxes.

### Cart
`POST /cart` takes the same `parts`. The checks are:
- Every part with variants needs one picked (`ORDERS_GROUP_VARIANT_REQUIRED`).
- A picked variant must be that part's own (`ORDERS_VARIANT_NOT_FOUND`).
- Picks for drops that are not in the box are refused (`ORDERS_GROUP_PART_INVALID`).

`GET /cart` returns `parts` (with labels) on the row, and in `checkoutItems`, ready to send to checkout. When the order is paid, the box's cart row with the same picks is removed.

---

## 4. Errors

| Code | HTTP | When |
| --- | --- | --- |
| `PRODUCTS_GROUP_PART_INVALID` | 400 | A part is missing, archived, a box, or the box itself. `details.problems` lists each one. |
| `PRODUCTS_GROUP_MIXED_ORGANIZATIONS` | 400 | Parts from two organizations. |
| `PRODUCTS_GROUP_PARTS_LOCKED` | 409 | Changing parts outside DRAFT or REJECTED. |
| `PRODUCTS_NOT_A_GROUP` | 400 | A box-only route on a normal drop. |
| `PRODUCTS_NOT_FOR_GROUP` | 400 | Setting an owner, collection or drop type on a box. |
| `PRODUCTS_PUBLISH_BLOCKED` | 400 | Publishing a box with no parts, no `totalSupply`, or a part that is archived or has no units. |
| `SKUS_GROUP_HAS_NO_UNITS` | 400 | Minting on a box. |
| `DROP_CONTENT_GROUP_HAS_NO_CONTENT` | 400 | Adding drop content to a box. |
| `ORDERS_GROUP_VARIANT_REQUIRED` | 400 | A part with variants has none picked. `details.partId` and `details.variantIds` say which. |
| `ORDERS_GROUP_PART_INVALID` | 400 | `parts` names a drop not in the box, `parts` was sent on a normal drop, or a `variantId` was sent on the box line itself. |
| `ORDERS_VARIANT_NOT_FOUND` | 400 | A picked variant is not the part's own. |
| `ORDERS_NOT_PURCHASABLE` | 400 | The box is not on sale, has no parts, or a part was archived. |
| `ORDERS_OUT_OF_STOCK` | 409 | The box cap is reached (`details.productId` = box), or a part has no free units (`details.productId` = part). |

---

## 5. Known limits
- **Refunds are per part line.** Refunding a whole box means refunding each of its lines. There is no single "refund this box" call yet.
- **Purchase limits** (`purchaseLimit`) are not enforced at checkout for any drop, boxes included.
- **Part sale windows.** A part's own release window and status do not block the box; the box's own window applies. A part must still be active and not archived.
- **Caching.** The cached box detail (5-minute TTL) can show a part's old name or variants for up to 5 minutes after the part changes. Checkout always reads live data.
- **Nesting.** Boxes inside boxes are not supported.
