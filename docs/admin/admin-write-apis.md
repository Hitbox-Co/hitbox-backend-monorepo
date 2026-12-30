# Admin Write APIs — Markets, Orders, Products, Releases, Media, Roles & Team

> The administrative **write** surface: everything that changes state rather
> than reporting it. Added alongside the read-only dashboard documented in
> [admin-console-api.md](admin-console-api.md).
>
> Session handling and the Clerk flow: [authentication.md](authentication.md).
> Endpoint-by-module reference: [admin-api-reference.md](admin-api-reference.md).
> Serialized-unit writes — minting and tag binding in
> [sku-api.md](sku-api.md), editing units and batch inventory edits in
> [sku-inventory-management.md](sku-inventory-management.md).

---

## 0. How "System Admin only" is enforced

You asked for several of these to be System-Admin-only. There is no role check
anywhere in this backend and there deliberately still isn't — a route that
names `HITBOX_SYSTEM_ADMIN` breaks the moment someone defines a second
platform-wide role through the Roles screen.

Instead, those routes require the matching capability **at `GLOBAL` scope**:

```ts
requirePermission('drop:manage', { globalOnly: true })
```

`globalOnly` is checked *after* the engine picks the widest grant the caller
holds, so it asks "was the grant that let you through a platform-wide one?"
Today `HITBOX_SYSTEM_ADMIN` is the only role holding these at `:global`, which
gives you exactly the restriction you asked for — and an operator who later
defines `HITBOX_PLATFORM_OPS` with `drop:manage:global` gets the same access
with no code change.

The practical consequence, and the one worth checking against your intent:

| Caller | `drop:manage` scope | Product / market writes |
|---|---|---|
| `HITBOX_SYSTEM_ADMIN` | `:global` | ✅ |
| `HITBOX_DROP_MANAGER` | `:global` | ✅ — **also passes** |
| `BRAND_ADMIN` | `:organization` | ❌ `403` |

Drop Manager holds `drop:manage:global` in the seeded catalog, so it passes the
product and market gates. If that is wrong, the fix is to narrow Drop Manager's
grant in `packages/access-control/src/domain/role-catalog.ts` — not to add a
role check here.

**Error when the scope is too narrow:**

```json
{ "error": { "code": "AUTHZ_FORBIDDEN",
             "message": "This action requires platform-wide administration rights",
             "details": null } }
```

### Gate summary

| Surface | Capability | `globalOnly` |
|---|---|---|
| Market read | `reports-dashboards:read` | no |
| Market create / update / archive | `drop:manage` | **yes** |
| Order read + detail | `order:read` | no |
| Order status change | `order:manage` | no — an org-scoped Order Manager ships their own orders |
| Product admin detail | `drop:read` | no |
| Product create / update / archive | `drop:manage` | **yes** |
| SKU unit read (list, summary, detail) | `collectible-instance:read` | no |
| SKU unit mint | `collectible-instance:manage` | no — a Brand Admin mints their own drop's edition |
| SKU **NFC tag binding** | `nfc-tag-claim:manage` | no — checked in addition to the mint gate |
| SKU unit edit (`PATCH /admin/skus/:skuId`) | `collectible-instance:manage` | no — against the drop's own organization |
| SKU **batch** edit, nested under a drop | `collectible-instance:manage` | no — against the drop's own organization |
| SKU **batch** edit, cross-drop | `collectible-instance:manage` | implicit — no product in the path, so only global grants match |
| SKU **tag lifecycle / vendor fields** | `nfc-tag-claim:manage` | no — checked per *field*, in addition to the edit gate |
| Product gallery read | `drop:read` | no |
| Product gallery attach / replace / remove | `drop:manage` | **yes** |
| Product price read | `drop:read` | no |
| Product price set / update / delete | `drop:manage` | **yes** |
| Organization directory | `drop:read` | no — it fills the drop form's brand picker |
| Artist directory | `drop:read` | no — same reason |
| Release read | `release-approval:read` | no |
| Release submit / amend | `release-approval:manage` | no |
| Release **approve** | `release-approval:manage` **+ be the drop's owner** | no — see §4.0 |
| Release **reject** | `release-approval:manage`, or override | no |
| Release **reopen** | `release-approval:override` | implicit |
| Release **reverse a decision** | `release-approval:override:global` | implicit — never into an approval |
| Media list / archive view | `assets-documents-upload:read` | no |
| Role list + permissions | `employee-role-mgmt:read` | no |
| Role create / update / delete | `employee-role-mgmt:manage` | **yes** |
| Team list | `employee-role-mgmt:read` | no |
| Assign role | `employee-role-mgmt:assign` | no |
| Revoke role | `employee-role-mgmt:delete` | no |

---

## 1. Markets — `/api/v1/admin/markets`

A market is the pricing region a buyer shops in: products carry one
`ProductPrice` per market, orders record the market they were placed in, and
exactly one market is the **default** that a buyer whose country maps nowhere
falls back to.

### `GET /admin/markets`

| Param | Type | Default |
|---|---|---|
| `includeArchived` | boolean | `false` |
| `isActive` | boolean | — |
| `page` / `limit` | int | `1` / `50` (max 200) |

```json
{
  "page": 1, "limit": 50, "total": 4,
  "items": [
    { "id": "5a9e…", "code": "IN", "name": "India", "currency": "INR",
      "isActive": true, "isDefault": true,
      "countryCodes": ["IN", "LK", "NP"],
      "usage": { "productPrices": 340, "orders": 8200 },
      "archivedAt": null,
      "createdAt": "2026-01-04T00:00:00.000Z",
      "updatedAt": "2026-09-01T00:00:00.000Z" }
  ]
}
```

Default market first, then alphabetical by `code`. `usage` is a live reference
count — non-zero `productPrices` means an archive will be refused.

### `GET /admin/markets/:marketId`

`{ "data": MarketResponse }`. `404 MARKETS_NOT_FOUND`.

### `POST /admin/markets` 🔒 platform-wide

```jsonc
{
  "code": "AE",                    // 2–12 chars, upper-cased server-side, unique
  "name": "United Arab Emirates",
  "currency": "USD",               // USD | INR | GBP
  "isActive": true,                // default true
  "isDefault": false,              // default false
  "countryCodes": ["AE", "OM"]     // ISO 3166-1 alpha-2, upper-cased
}
```

→ `201 { "data": MarketResponse }`

### `PATCH /admin/markets/:marketId` 🔒 platform-wide

Same body minus `code`, all fields optional, unknown fields rejected.

> **`code` is immutable.** It is the stable key dashboards and saved reports
> reference; renaming it silently would break every saved view. Create a new
> market instead.

`countryCodes` is **replaced wholesale**, not merged. Send the full list.

### `DELETE /admin/markets/:marketId` 🔒 platform-wide

Soft archive → `200 { "data": MarketResponse }`. Sets `isActive: false`,
`isDefault: false`, `archivedAt`, and frees the country mappings so they can be
remapped to a live market. The row survives because orders reference it and an
order must always be able to name the market it was placed in.

### The three invariants, and the errors they produce

| Code | Status | When |
|---|---|---|
| `MARKETS_CODE_TAKEN` | 409 | `code` already exists |
| `MARKETS_COUNTRY_TAKEN` | 409 | A country is already mapped elsewhere. `details.countryCodes` names them |
| `MARKETS_DEFAULT_REQUIRED` | 400 | Clearing / deactivating / archiving the **default** market |
| `MARKETS_IN_USE` | 409 | Archiving a market with live `ProductPrice` rows. `details.productPrices` gives the count |

**Exactly one default market must exist at all times.** Promoting a market to
default demotes the previous one *in the same transaction* — between two
separate statements the platform would have zero defaults, and any order placed
in that window resolves its market to nothing. You cannot clear the flag on the
only market that has it; promote a different one instead, which moves it
atomically.

---

## 2. Orders — `/api/v1/admin/orders`

### `GET /admin/orders`

| Param | Type | Notes |
|---|---|---|
| `status` | `PENDING_PAYMENT` `PAID` `PROCESSING` `SHIPPED` `DELIVERED` `CANCELLED` `REFUNDED` | |
| `buyerEmail` | string | Partial, case-insensitive. **Requires `buyer-profile:read`** |
| `productCode` | string | Exact match on `Product.groupCode` |
| `marketId`, `organizationId` | uuid | |
| `from`, `to` | ISO date | Half-open on `placedAt` |
| `page` / `limit` | int | `1` / `20` (max 100) |

```jsonc
{
  "page": 1, "limit": 20, "total": 18420,
  "items": [
    {
      "id": "o-1111…", "status": "DELIVERED", "quantity": 3,
      "productId": "p-0003…",
      "productCode": "482910370000",      // was productId-only
      "productName": "Neon Drift #002",
      "variantId": null, "skuId": "sku-402…",
      "marketId": "5a9e…", "organizationId": "org-1…",
      "placedAt": "2026-09-11T05:30:00.000Z",
      "shippedAt": "2026-09-12T…", "deliveredAt": "2026-09-16T…",

      "buyerId": "3f2a9b11-…",            // only with buyer-profile:read
      "buyerEmail": "ana@example.com",    // was buyerId-only
      "buyerName": "Ana Duarte",

      "amount": "448.00",                 // only with payment-royalty:read
      "unitPrice": "149.33", "currency": "USD"
    }
  ]
}
```

### What changed from the dashboard's `/admin/dashboard/orders`

You asked for buyer id → buyer email and product id → product code. Both are
now resolved **at the database**, so a page of 20 orders costs two joins rather
than 40 client-side lookups:

| Was | Now |
|---|---|
| `buyerId` only, truncated to `3f2a9b11…` | `buyerEmail` + `buyerName`, with `buyerId` kept alongside |
| `productId` only | `productCode` (`Product.groupCode`) + `productName`, with `productId` kept |

The ids are still returned because that is what the detail route and every
other API keys on — the additions are for the human reading the table.

> Filtering by `buyerEmail` without `buyer-profile:read` is a **403**, not a
> silently-ignored filter. Otherwise the result count would let a caller who
> may not see buyers confirm that an address exists.

### `GET /admin/orders/:orderId` — full detail

```jsonc
{
  "data": {
    // …every field from the list item, plus:
    "gateway": "STRIPE",
    "trackingNote": "DHL Express 7741…",   // legacy text; the real data is `shipment`
    // + history[], shipment, shipments[], canRecordShipment, canCorrectShipment
    //   — see orders/order-history-and-shipments.md §6
    "termsAcceptedAt": "2026-09-11T05:29:00.000Z",
    "updatedAt": "…", "archivedAt": null,
    "market": { "id": "5a9e…", "code": "IN", "name": "India", "currency": "INR" },

    "skuUnits": [
      { "skuId": "sku-402…", "skuCode": "SKU-0014", "serialNumber": 14,
        "allocation": "ALLOCATED",
        "claimedStatus": "CLAIMED", "tagId": "04A2237FE",
        "tagLifecycleState": "ACTIVE", "ownerId": "u-220…",
        "resaleBlocked": false,
        "reservationId": "ir-9…", "reservationExpiresAt": "2026-09-11T06:29:00.000Z" }
    ],

    "addresses": [
      { "usage": "SHIPPING", "label": "HOME", "labelCustom": null,
        "recipientName": "Ana Duarte", "line1": "…", "line2": null,
        "city": "Mumbai", "state": "MH", "postalCode": "400001",
        "countryCode": "IN", "phone": "+91…" }
    ],

    "allowedTransitions": ["SHIPPED"],

    "payments": [                          // only with payment-royalty:read
      { "id": "pt-1…", "status": "SUCCEEDED", "gateway": "STRIPE",
        "amount": "448.00", "currency": "USD", "createdAt": "…" }
    ],
    "refunds": []                          // only with payment-royalty:read
  }
}
```

#### SKU unit allocation

`skuUnits` is the answer to "which physical items is this order holding". It
merges two sources that represent the same thing at different lifecycle points:

| `allocation` | Means |
|---|---|
| `ALLOCATED` | The SKU is the order's — payment settled (`Order.skuId`, or a `COMMITTED` reservation) |
| `HELD` | A temporary hold while payment is pending; `reservationExpiresAt` is when a sweeper releases it |
| `RELEASED` | The hold expired or the order was cancelled; the unit went back to stock |

They are keyed by SKU with allocation winning over a hold for the same unit, so
an order for quantity 3 with 1 settled and 2 pending renders as **three** rows,
not five. This is what makes "why has this not shipped" answerable.

`allowedTransitions` is precomputed so the UI enables exactly the buttons that
will work, instead of discovering the rule by getting a 400.

> **Money:** the order detail's `money` summary, payments, refunds and the
> refund workflow (with `allowedActions` per refund) are documented in
> [orders/order-payments-and-refunds-api.md](../orders/order-payments-and-refunds-api.md).
>
> **Packing:** which physical unit (NFC tag) goes into the parcel is chosen
> by scanning at packing, and an order can't move to `SHIPPED` until that's
> done — see [orders/order-unit-assignment-api.md](../orders/order-unit-assignment-api.md).
> Until then `skuId` is a provisional placeholder.

### `PATCH /admin/orders/:orderId/status`

```jsonc
{
  "status": "DELIVERED",            // PROCESSING | DELIVERED | CANCELLED (unpaid orders only)
  "reason": "Carrier shows delivered" // REQUIRED when status is CANCELLED; recorded on the order history
}
```

→ `200 { "data": OrderDetail }` — the full refreshed detail, so the screen does
not need a second fetch.

#### The lifecycle graph

```text
PENDING_PAYMENT ──▶ CANCELLED   (by an admin, or the checkout sweep when unpaid)
       │
       ▼ (payments module)
     PAID ──▶ PROCESSING ──▶ SHIPPED ──▶ DELIVERED
       └────────────┴──────────────┴───────────┴──▶ REFUNDED (refund pipeline)
```

**Only an unpaid order can be cancelled.** Cancelling a `PENDING_PAYMENT`
order also releases its stock hold, so the unit is back on sale at once. A
`PAID` / `PROCESSING` order is refused with `ORDERS_CANCEL_REQUIRES_REFUND`:
the buyer has paid, so "cancel" is a refund (`physicalReturnRequired: false`),
which returns the money and puts the never-shipped unit back on sale. Unpaid
orders are also cancelled automatically by the checkout sweep. See
[orders/checkout-sweep.md](../orders/checkout-sweep.md).

**`SHIPPED` is set by recording the shipment**, never through this endpoint
(`400 ORDERS_SHIPMENT_REQUIRED`): `POST /admin/orders/:orderId/shipment` with the
carrier and tracking number, which the buyer then sees. Every status change, by
anyone or anything, is also written to the order's `history[]`, and changes made
here are audited (`order.status.change`). See
[orders/order-history-and-shipments.md](../orders/order-history-and-shipments.md).

**`PAID` and `REFUNDED` are not settable by hand.** They are written by the
payments and refund pipelines, and an operator typing them would decouple the
order from the transaction that justifies it. They appear as *source* states
only; `REFUNDED` is terminal.

`DELIVERED` is terminal too except for a refund — a delivered order can still
be refunded, it cannot go back to being in transit.

| Code | Status | When |
|---|---|---|
| `ORDERS_STATUS_NOT_SETTABLE` | 400 | Tried to set `PAID` / `REFUNDED` |
| `ORDERS_SHIPMENT_REQUIRED` | 400 | Tried to set `SHIPPED`. Record the shipment instead |
| `ORDERS_CANCEL_REQUIRES_REFUND` | 400 | Tried to cancel a `PAID` / `PROCESSING` order. Refund it instead |
| `ORDERS_INVALID_TRANSITION` | 400 | e.g. `DELIVERED → PROCESSING`. `details` carries `{ from, to, allowed[] }` |
| `ORDERS_INVALID_TRANSITION` | 409 | Another operator changed it first — reload and retry |
| `ORDERS_NOT_FOUND` | 404 | Missing **or** out of your scope |

Setting the status it already has is a **no-op returning 200**, not an error —
a double-clicked button should not read as a failure.

`shippedAt` / `deliveredAt` are stamped automatically on entering those states.
The status change is guarded by the order's current status at the database
(`updateMany … WHERE status = from`), so two simultaneous "Mark delivered"
clicks produce one update and one clean 409 rather than a lost write.

---

## 3. Products — `/api/v1/admin/products`

> ⚠ **Security fix included here.** `POST`/`PATCH`/`DELETE /api/v1/products`
> previously sat behind `requireAuth` **alone** — any signed-in buyer could
> create or archive a drop. Those routes have been **removed** from the public
> router and re-mounted here behind a capability. Update any client calling the
> old paths.

`GET /api/v1/products`, `/products/:id` and `/products/code/:groupCode` remain
public and read-only.

### `GET /admin/products/:id` — the detail screen

| Param | Type | Default |
|---|---|---|
| `skuPage` | int | `1` |
| `skuLimit` | int | `50` (max 200) |
| `claimedStatus` | `UNCLAIMED` `CLAIMED` `IN_TRANSFER` `FLAGGED` | — |

```jsonc
{
  "data": {
    // …the full product record (groupCode, name, status, images, price, variants…)

    "performance": {
      "skuTotal": 500,
      "claimed": 310, "unclaimed": 190,
      "reservedHeld": 12, "reservedCommitted": 8,
      "orders": 330,
      "ordersByStatus": { "DELIVERED": 300, "SHIPPED": 20, "PROCESSING": 10 },
      "revenue": { "USD": "49170.00", "INR": "412000.00" },
      "resaleActive": 15,
      "wishlists": 796
    },

    "skuUnits": {
      "page": 1, "limit": 50, "total": 500,
      "items": [
        { "skuId": "sku-402…", "skuCode": "SKU-0014", "serialNumber": 14,
          "variantId": null,
          "claimedStatus": "CLAIMED",
          "ownerId": "u-220…",
          "ownerEmail": "ana@example.com", "ownerHandle": "ana",
          "tagId": "04A2237FE", "tagLifecycleState": "ACTIVE",
          "vendorId": "v-9…",
          "resaleBlocked": false, "resaleBlockedReason": null,
          "tamperStatus": null, "lastTapCounter": 7,
          "isActive": true, "createdAt": "2026-08-01T00:00:00.000Z" }
      ]
    }
  }
}
```

> **Artists (claim-blind callers) get less.** `performance` has no `claimed` or
> `unclaimed`; units have no `claimedStatus`, `ownerId`, `ownerEmail`,
> `ownerHandle`, `tagLifecycleState` or `lastTapCounter`; `?claimedStatus=` is
> refused with 400 `PRODUCTS_FILTER_NOT_ALLOWED`. Staff and brand admins see the
> shape above. See [admin-api-reference.md](admin-api-reference.md).

> **Masked drop readers (`drop:read:masked`, the Content Manager) get no commerce
> data.** The record omits `complianceStatus`, `purchaseLimit`,
> `oddsDisclosureRef`, `price` and `boxes`. `performance` omits `orders`,
> `ordersByStatus`, `revenue`, `wishlists`, `resaleActive`, `reservedHeld` and
> `reservedCommitted`. Omitted means the key is absent, never `null`.
> `totalSupply` and `performance.skuTotal` stay, because exclusive content picks
> units by serial 1…`totalSupply`. `GET /admin/products/:id/prices` is refused
> with 403 `AUTHZ_FORBIDDEN`. See
> [masked-drop-read.md](../authorization/masked-drop-read.md).

> **Sales figures need an order grant, revenue a payment grant.** The Drop
> Manager holds neither: `performance` is `skuTotal`, `claimed` and `unclaimed`
> only, and `boxes` is `remaining` only. A Brand Employee gets everything except
> `revenue`. The keys are absent, never `null`. See
> [drop-sales-visibility.md](../authorization/drop-sales-visibility.md).

**The six performance counts are read together in one round trip**, not six
sequential queries, because they must agree with each other. A page that
fetches inventory and sales separately can render "500 minted, 620 sold" while
both halves are individually correct.

`revenue` is keyed by currency and excludes cancelled orders. Never sum across
currencies — there is no FX rate in the system.

SKU units expose the owner by **email**, not just id: an operator looking at
unit #14 of a disputed drop needs to know who holds it.

Units are paginated because a 10,000-unit edition is a legitimate drop and the
detail payload must not grow with it.

### `POST /admin/products` 🔒 platform-wide

Body as documented in [api-reference.md](../api-reference.md) — `name`,
`description`, `vertical`, `category`, `rarity`, `totalSupply`,
`purchaseLimit`, `collectionId`, `artistId`, `organizationId`, `releaseStart`,
`releaseEnd`, `status`, `isAgeSpecific`, `minimumAge`, `oddsDisclosureRef`,
`groupCode` (4-digit suffix).

`rewardPoints` isn't part of this body. A drop starts at `0`, and only a
System Admin changes it, with `PUT /admin/products/:id/reward-points`
(`drop:configure:global`, which a Drop Manager doesn't hold). See
[drop-reward-points.md](drop-reward-points.md).

→ `201 { "data": ProductResponse }`. The 12-digit `groupCode` is generated
server-side: 8 random digits + your 4-digit suffix, retried on collision.

**`prices` is required — at least one market price.** A drop with no price is
not purchasable in any market, so the API refuses to create one:

```json
{ "name": "Neon Drift", "prices": [ { "marketCode": "IN", "amount": "1999.00" } ] }
```

⚠️ **Breaking change** — a create that previously omitted `prices` now returns
`422`. Full contract, including per-market pricing, the deliberate absence of a
`currency` field, and `PUT/PATCH/DELETE /admin/products/:id/prices`:
[product-upload-api.md 3](product-upload-api.md).

**Optional `skus` block — mint the edition in the same request:**

```json
{ "name": "Neon Drift — Series 2", "totalSupply": 500, "skus": { "count": 500 } }
```

The product and its serialized units are written in one transaction, so the
request either produces a drop with 500 units or produces nothing. The response
then carries an extra `skus` key reporting `minted`, `firstSerial`,
`lastSerial` and `skuCodes`; the key is **absent** when no block was sent.

There is deliberately no `tagIds` (or `chips`) here — binding a physical NFC tag needs
`nfc-tag-claim:manage`, which this route does not check. Full contract,
including minting more units later and reading them back:
[sku-api.md](sku-api.md).

### `PATCH /admin/products/:id` 🔒 platform-wide

Same fields minus `groupCode`. Set `collectionId` / `artistId` /
`organizationId` to `null` to detach.

### `DELETE /admin/products/:id` 🔒 platform-wide

Soft archive → `204`. Sets `archivedAt`, `isActive: false` **and**
`status: ARCHIVED` — all three, because the current schema splits soft-delete,
kill-switch and lifecycle, and leaving any unset keeps the row visible to a
query checking a different one.

---

## 4. Release approvals — `/api/v1/admin/releases`

The review workflow gating `Product.status`. **This module did not exist
before** — `packages/releases` was schema-only.

`ReleaseApproval` is **append-only per version**: resubmitting a rejected drop
creates version N+1 rather than overwriting the rejection, so the whole review
trail survives. That is what makes "why was this bounced twice" answerable six
months later.

### 4.0 Who is entitled to approve — read this before wiring the buttons

**The party that owns the drop approves it, and nobody approves on their
behalf.** Resolved from the drop's organization when the review opens and
frozen on the row as `authority`:

| The drop's organization | `authority` | Who must approve |
|---|---|---|
| `ARTIST_INDIVIDUAL` | `ARTIST` | the artist named on the drop |
| `BRAND` | `ORGANIZATION` | someone with a role **in** that brand |
| `HITBOX`, or none | `PLATFORM` | HitBox staff |

`Organization.type` is the discriminator rather than "does the drop have an
`artistId`", because most brand drops have both: a Lumen drop carries
`artistId = Lumen` **and** `organizationId = Lumen Studios (BRAND)`. The artist
is signed to the brand, and the brand is accountable.

**A HitBox System Admin cannot approve a brand's or an artist's drop.** Not a
scoping accident — an approval carries a named person's acceptance of the legal
compliance terms, and an administrator accepting those for a brand would record
consent that brand never gave. What the administrator *can* do:

| Action | Owner | HitBox admin |
|---|---|---|
| Approve | ✅ | ❌ `403 RELEASES_NOT_THE_APPROVER` |
| Reject | ✅ | ✅ — refusal is broader than consent |
| Reverse a decision → REJECTED | ❌ | ✅ (override) |
| Reverse a decision → APPROVED | ❌ | ❌ **never** — reopen instead |
| Reopen for another decision | ❌ | ✅ (override) |

Drive the two buttons from `canApprove` and `canReject` on the detail response,
**not** from one `canDecide` flag — for an administrator looking at a brand's
drop those two differ, and `approveBlockedReason` is the sentence to show.

### 4.0.1 The legal compliance tickmark

Approving **requires** `acceptLegalCompliance: true`. Omitting it, or sending
`false`, is a `422`; the schema refuses it before the service is reached.

The detail response carries the exact wording to show
(`legalComplianceStatement`) and its version
(`legalComplianceVersionRequired`). Render it as an **unticked** checkbox —
never pre-ticked, and never a hidden field. What gets stored on the approval is
`legalComplianceAccepted`, `legalComplianceAcceptedAt` and
`legalComplianceVersion`, so the trail records *which* wording was accepted
rather than merely that a box was ticked.

Rejecting needs no acceptance — refusing to publish something carries no
liability — but it still requires a `comment`.

### `GET /admin/releases`

| Param | Type | Notes |
|---|---|---|
| `status` | `PENDING` `APPROVED` `REJECTED` | |
| `complianceStatus` | `PENDING` `CLEARED` `FLAGGED` | |
| `productId`, `approverId` | uuid | |
| `latestOnly` | boolean | `true` collapses to the newest version per product — **the review queue** |
| `page` / `limit` | int | `1` / `20` (max 100) |

Ordered **pending first, then newest** — the queue an approver works through,
not a chronological archive.

```jsonc
{
  "page": 1, "limit": 20, "total": 31,
  "items": [
    {
      "id": "ra-1…", "productId": "p-991…",
      "status": "PENDING", "version": 2,
      "comment": null,
      "complianceStatus": "PENDING",
      "oddsDisclosureRef": null,
      "approverId": "u-780…",
      "approverEmail": "compliance@hitbox.demo",
      "approverName": "Kenji Watanabe",
      "checkedById": null, "checkedAt": null,
      "decidedAt": null,
      "createdAt": "2026-09-08T10:00:00.000Z",
      "updatedAt": "2026-09-08T10:00:00.000Z",
      "product": {
        "id": "p-991…", "groupCode": "482910370000",
        "name": "Neon Drift #002",
        "status": "SUBMITTED", "complianceStatus": "PENDING",
        "isAgeSpecific": false, "minimumAge": null,
        "oddsDisclosureRef": null,
        "totalSupply": 500,
        "organizationId": "org-1…", "artistId": "ar-2…"
      }
    }
  ]
}
```

Surface `isAgeSpecific`, `minimumAge` and `oddsDisclosureRef` prominently —
they are the compliance sign-off the approver is accountable for.

### `GET /admin/releases/:approvalId` — full detail

Everything above, plus:

```jsonc
{
  "history": [
    { "id": "ra-0…", "version": 1, "status": "REJECTED",
      "comment": "Odds disclosure missing.",
      "complianceStatus": "FLAGGED",
      "approverId": "u-780…", "approverEmail": "compliance@hitbox.demo",
      "decidedAt": "2026-09-05T…", "createdAt": "2026-09-04T…" }
  ],
  "canDecide": true,
  "blockedReason": null
}
```

`history` is every prior decision on the product, newest version first.
`canDecide` / `blockedReason` tell the UI whether to enable the buttons —
`blockedReason` reads *"Already decided as REJECTED. Reversing it requires the
override permission."*

### `POST /admin/releases` — open a review

```jsonc
{ "productId": "p-991…", "comment": "Ready for compliance review." }
```

→ `201`. Creates version N+1 and moves the product to `SUBMITTED` **in one
transaction** — a product sitting in `DRAFT` with an open approval against it
is a state no screen can explain.

`409 RELEASES_ALREADY_PENDING` if the product already has an undecided review;
`details` carries the open `approvalId` and `version`.

### `PATCH /admin/releases/:approvalId` — amend an undecided review

```jsonc
{
  "comment": "Chasing the odds disclosure.",
  "complianceStatus": "PENDING",
  "oddsDisclosureRef": "https://…"
}
```

The reviewer's working notes before they commit. **Refused once `decidedAt` is
set** (`409 RELEASES_ALREADY_DECIDED`) — reversing a recorded decision needs
the override path below.

### `POST /admin/releases/:approvalId/decision` — approve or reject

```jsonc
{
  "status": "APPROVED",              // APPROVED | REJECTED
  "acceptLegalCompliance": true,     // REQUIRED, and must be true, when approving
  "comment": "Cleared.",             // REQUIRED when rejecting
  "complianceStatus": "CLEARED",     // defaults: CLEARED on approve, FLAGGED on reject
  "oddsDisclosureRef": "https://…"
}
```

**Who may call this depends on the drop — see §4.0.** An approval from anyone
but the owner is `403 RELEASES_NOT_THE_APPROVER`, and the message names who is
entitled. A rejection is wider: the owner or an override holder.

→ `200 { "data": ReleaseApprovalDetail }`

**One transaction, three writes**, because the three are one fact: the approval
row is the evidence, `Product.complianceStatus` is what the catalog reads, and
`Product.status` is what the storefront reads. A partial apply leaves a drop
reviewers believe is approved and buyers cannot see.

| Decision | `Product.status` becomes |
|---|---|
| `APPROVED` | `APPROVED` — cleared for release. Publishing is a separate step |
| `REJECTED` | `REJECTED` |

Compliance refusals, checked here rather than left to the UI because the
approval row is what an audit reads:

| Code | Status | When |
|---|---|---|
| `RELEASES_COMPLIANCE_INCOMPLETE` | 400 | Approving an age-restricted drop with no `minimumAge` |
| `RELEASES_COMMENT_REQUIRED` | 422 | Rejecting with no `comment` |
| `RELEASES_LEGAL_ACCEPTANCE_REQUIRED` | 422 | Approving without `acceptLegalCompliance: true` |
| `RELEASES_NOT_THE_APPROVER` | 403 | You are not the party entitled to decide this drop |
| `RELEASES_ALREADY_DECIDED` | 409 | Deciding twice without `release-approval:override:global` |
| `RELEASES_NOT_REOPENABLE` | 409 | Reopening a review that was never decided |

Clearing compliance with no odds disclosure reference logs a **warning** rather
than refusing — a non-randomised drop legitimately has none.

### `POST /admin/releases/:approvalId/reopen` — send it back to its owner

**Capability:** `release-approval:override`.

The administrator's answer to a rejection they disagree with, and to an owner
who rejected by mistake.

```json
{ "reason": "The rights query was resolved — please take another look." }
```

→ `201 { "data": ReleaseApprovalDetail }` — the **new** version.

What it does and does not do:

- Opens version N+1 in `PENDING`, and moves `Product.status` back to
  `SUBMITTED`.
- Carries the **same `authority`** forward, so the same party is asked again.
  Not re-derived — if the drop changed hands since, the party that was asked is
  the party asked again.
- Records `reopenedFromVersion`, `reopenedById`, `reopenedAt` and
  `reopenReason` on the new row, so a reopened review is distinguishable from
  an ordinary resubmission.
- **Approves nothing.** The owner still has to approve, tickmark and all.

The rejection it came from is left intact. A new version rather than clearing
`decidedAt`, because the rejection is evidence — "why was this bounced twice"
has to stay answerable.

`409 RELEASES_NOT_REOPENABLE` if the review was never decided;
`409 RELEASES_ALREADY_PENDING` if the drop already has an open review.

### Reversing a decision

Requires `release-approval:override:global`, held only by
`HITBOX_SYSTEM_ADMIN`. That is what keeps "I changed my mind" separate from "I
am overruling a compliance officer". With it, `POST /decision` succeeds on an
already-decided row; without it, `409`.

**It can only reverse toward `REJECTED`.** Overriding into an approval is
refused outright — it would record a legal acceptance the owner never gave,
which is exactly what §4.0 exists to prevent. The route back to `APPROVED` is
`/reopen`, and then the owner decides.

### The transaction record

Every action writes to the audit trail (`AuditEvent`) as well as to the
approval row:

| Action | `eventType` | Recorded |
|---|---|---|
| Submit | `release.submit` | version, resolved authority |
| Approve | `release.approve` | acceptance + version of the terms, authority |
| Reject | `release.reject` | the note, in `metadata.note` |
| Amend | `release.amend` | before/after of the compliance notes |
| Reopen | `release.reopen` | the reason, and which version it came from |

**A refused approval is recorded too**, as `result: DENIED` with the reason —
somebody who is not the owner attempting to approve is exactly the event a
compliance review wants to see, and it leaves no other trace. `actorType` says
which hat they wore on *that* drop (`ARTIST`, `BRAND_EMPLOYEE`,
`HITBOX_ADMIN`), derived from their relationship to it rather than their role
name.

The trail is written with `record()`, not `emit()` — an approval whose audit
write failed is an approval nobody can account for, so it fails the request.

---

## 5. Media — archive view

The list endpoint gained an `archived` filter.

```http
GET /api/v1/admin/media?archived=archived&page=1&limit=50
```

| `archived` | Returns |
|---|---|
| `live` | **Default.** Assets not archived |
| `archived` | Only archived assets — the recycle-bin view |
| `all` | Both |

Response shape is unchanged (see
[admin-console-api.md 11](admin-console-api.md)); archived rows carry a
non-null `archivedAt`.

**`live` is the default deliberately.** The media browser shows what is in use,
and an archived asset reappearing in it reads as "the delete did not work".

> `DELETE /admin/media/:assetId` remains a **soft** archive — the row and the
> S3 object both survive, because `ProductImage` and `ContentBundleItem`
> reference the asset. There is no un-archive endpoint yet; say the word if the
> recycle-bin view needs a restore button.

---

## 6. Roles — `/api/v1/admin/authz/roles`

### `GET /admin/authz/roles?domain=BUSINESS` — all roles **with their permissions**

Already returns the full permission list per role — no extra call needed to
render a role's capabilities.

```json
{ "data": [
  { "id": "r-1…", "name": "HITBOX_SYSTEM_ADMIN", "displayName": "HitBox System Admin",
    "entityGroup": "hitbox_seller_org", "domain": "BUSINESS",
    "isSystem": true, "isActive": true,
    "createdAt": "2026-01-04T00:00:00.000Z",
    "permissions": [
      { "key": "drop:manage:global", "description": "Full control of the drop catalog" },
      { "key": "order:manage:global", "description": null }
    ] }
] }
```

`GET /admin/authz/roles/:roleId` returns one role in the same shape.

### `POST` / `PATCH` / `DELETE /admin/authz/roles` 🔒 platform-wide

Now require `employee-role-mgmt:manage` **at `:global`**. A Brand Admin holding
it at `:organization` may still *grant* existing roles inside their
organization — they may not author the roles everyone else is granted.

```jsonc
// POST
{
  "name": "BRAND_CONTENT_EDITOR",      // SCREAMING_SNAKE_CASE, immutable
  "displayName": "Brand Content Editor",
  "entityGroup": "brand_artist",       // end_user | brand_artist | hitbox_seller_org
  "domain": "BUSINESS",                // BUSINESS | TECHNICAL
  "permissions": ["content-unlock:read:organization"]   // keys, from the catalog
}

// PATCH — displayName, entityGroup, isActive, permissions
```

Editing `permissions` **replaces** the set. `domain` is absent by design: a
role's domain is immutable, because flipping BUSINESS → TECHNICAL would
silently re-authorise everyone already holding it.

Build the picker from `GET /admin/authz/permissions?shape=grouped`. Unknown
permission strings are rejected — the catalog is the authority and nothing
outside it may invent a capability. Every permission must belong to the role's
own `domain`.

`isSystem: true` roles are seeded and must render read-only.

---

## 7. Team — `/api/v1/admin/authz/team`

### `GET /admin/authz/team`

| Param | Type | Default | Notes |
|---|---|---|---|
| `search` | string | — | Full name, email or handle, case-insensitive |
| `internalOnly` | boolean | **`true`** | HitBox internal staff only |
| `page` / `limit` | int | `1` / `20` (max 100) |

```json
{
  "page": 1, "limit": 20, "total": 23,
  "items": [
    { "userId": "3f2a9b18-1c4d…",
      "fullName": "Ana Duarte", "handle": "ana",
      "email": "ana.duarte@hitbox.demo",
      "avatarUrl": null, "isActive": true,
      "joinedAt": "2026-02-15T00:00:00.000Z",
      "roles": [
        { "assignmentId": "ra-1…", "roleId": "r-1…",
          "name": "HITBOX_SYSTEM_ADMIN", "displayName": "System Admin",
          "domain": "BUSINESS", "entityGroup": "hitbox_seller_org",
          "isSystem": true,
          "scopeType": "GLOBAL", "organizationId": null,
          "grantedAt": "2026-02-15T00:00:00.000Z" }
      ] }
  ]
}
```

### System-privilege users only

`internalOnly` defaults to **`true`**: only people holding a role whose
`entityGroup` is `hitbox_seller_org` — System Admin, Drop Manager, Content
Manager, Order Manager, Finance Admin, Support, Compliance Officer, Platform
Engineer, Full Stack Engineer. Brand Admin, Brand Employee and Artist holders
are excluded.

Pass `internalOnly=false` to include brand and artist role-holders.

**Identity is email-first.** `email` is the primary column; `userId` is still
returned because the assign/revoke routes key on it.

One row per person with roles nested — a person holding two roles appears
**once**. Their effective permissions are the union; nothing merges roles.

### Assign a role

```http
POST /api/v1/admin/authz/users/:userId/roles
```
Requires `employee-role-mgmt:assign`.

```jsonc
{
  "roleId": "r-1…",
  "scopeType": "ORGANIZATION",       // optional — defaults to the role's natural scope
  "organizationId": "org-1…"         // required for ORG scope; see the table below
}
```

→ `201 { "data": AssignmentResponse }`

**The scope is decided by the role's persona family (`entityGroup`), not trusted
from the caller.** Direct assignment and invitations apply the same rule.

| Persona family | Scopes accepted | Omitted → | What happens otherwise |
|---|---|---|---|
| `brand_artist` (ARTIST, BRAND_ADMIN, BRAND_EMPLOYEE) | `ORGANIZATION` | `ORGANIZATION` | `OWN` is corrected to `ORGANIZATION`. `GLOBAL` is refused (400). With no `organizationId`, a solo `ARTIST_INDIVIDUAL` organization is created or reused for the user and the role is scoped to it |
| `end_user` | `OWN` | `OWN` | `GLOBAL` or `ORGANIZATION` is refused (400) |
| `vendor` | `OWN` | `OWN` | `GLOBAL` or `ORGANIZATION` is refused (400) |
| `hitbox_seller_org` (HitBox staff) | any | `GLOBAL` | — |

The response carries the scope actually stored, so read `scopeType` and
`organizationId` from it rather than echoing what was sent. The duplicate check
(`ASSIGNMENT_EXISTS`) runs against the corrected scope.

| Code | Status | When |
|---|---|---|
| `ACCESS_CONTROL_SCOPE_NOT_ALLOWED` | 400 | The role's persona family does not accept that scope (`"ARTIST cannot be assigned at GLOBAL scope."`), or an `organizationId` was sent with a non-organization scope. `details.allowedScopes` lists what it accepts |
| `ACCESS_CONTROL_ASSIGNMENT_EXISTS` | 409 | Already holds it at that scope |
| `ACCESS_CONTROL_MISSING_ORG_SCOPE` | 400 | ORG-scoped role with no `organizationId` |
| `ACCESS_CONTROL_ROLE_NOT_FOUND` | 404 | Unknown or deactivated role |

An org-scoped assigner may only grant inside their own organizations — the
engine compares the assignment's organization to the caller's reach and
returns `403` otherwise. No client-side filtering needed.

### Revoke a role

```http
DELETE /api/v1/admin/authz/users/:userId/roles/:roleId?organizationId=org-1…
```
Requires `employee-role-mgmt:delete`. → `204`.

**Revoking is a soft delete.** The assignment row survives with `revokedAt` set
so an audit can still answer "who held what in March"; revoked assignments
confer nothing. Pass `?includeRevoked=true` to
`GET /admin/authz/users/:userId/roles` to show history.

### Cache timing

Grants are cached with a short TTL and invalidated across instances on change.
The assigning caller's own next request sees the change immediately (the cache
is evicted before the response returns), but **another** session may lag by a
few seconds. Refetch the team list after a grant rather than asserting
instantly.

---

## 8. New error codes

| Code | Status | Module |
|---|---|---|
| `MARKETS_NOT_FOUND` | 404 | markets |
| `MARKETS_CODE_TAKEN` | 409 | markets |
| `MARKETS_COUNTRY_TAKEN` | 409 | markets |
| `MARKETS_IN_USE` | 409 | markets |
| `MARKETS_DEFAULT_REQUIRED` | 400 | markets |
| `ORDERS_NOT_FOUND` | 404 | orders |
| `ORDERS_INVALID_TRANSITION` | 400 / 409 | orders |
| `ORDERS_STATUS_NOT_SETTABLE` | 400 | orders |
| `RELEASES_NOT_FOUND` | 404 | releases |
| `RELEASES_ALREADY_DECIDED` | 409 | releases |
| `RELEASES_ALREADY_PENDING` | 409 | releases |
| `RELEASES_COMMENT_REQUIRED` | 422 | releases |
| `RELEASES_COMPLIANCE_INCOMPLETE` | 400 | releases |
| `SKUS_NOT_FOUND` | 404 | skus |
| `SKUS_PRODUCT_NOT_FOUND` | 404 | skus |
| `SKUS_SUPPLY_EXCEEDED` | 409 | skus |
| `SKUS_VARIANT_SUPPLY_EXCEEDED` | 409 | skus |
| `SKUS_TAG_TAKEN` | 409 | skus |
| `SKUS_SERIAL_TAKEN` | 409 | skus |
| `SKUS_VARIANT_MISMATCH` | 400 | skus |
| `SKUS_FORBIDDEN` | 403 | skus |
| `SKUS_UNIT_NOT_IN_PRODUCT` | 409 | skus |
| `SKUS_TAG_ALREADY_BOUND` | 409 | skus |
| `SKUS_TAG_REPLACE_REFUSED` | 409 | skus |
| `PRODUCTS_MEDIA_UNAVAILABLE` | 400 | products |
| `PRODUCTS_IMAGE_ASSET_INVALID` | 400 | products |
| `PRODUCTS_IMAGE_DUPLICATE` | 409 | products |
| `PRODUCTS_IMAGE_NOT_FOUND` | 404 | products |
| `PRODUCTS_MARKETS_UNAVAILABLE` | 400 | products |
| `PRODUCTS_PRICE_MARKET_INVALID` | 400 | products |
| `PRODUCTS_PRICE_REQUIRED` | 409 | products |
| `PRODUCTS_PRICE_NOT_FOUND` | 404 | products |
| `ORGANIZATIONS_NOT_FOUND` | 404 | organizations |
| `ARTIST_NOT_FOUND` | 404 | artist |
| `BODY_REQUIRED` | 400 | shared — no JSON body was parsed |
| `PRODUCTS_MINTING_UNAVAILABLE` | 400 | products |
| `PRODUCTS_SUPPLY_EXCEEDED` | 400 | products |
| `AUTHZ_FORBIDDEN` | 403 | any `globalOnly` route, when the grant is org-scoped |

---

## 9. Integration checklist

- [ ] Expect `403 AUTHZ_FORBIDDEN` on every 🔒 route unless the caller's grant is `:global`
- [ ] Move product create/update/delete calls from `/api/v1/products` to `/api/v1/admin/products`
- [ ] Drive the order status buttons from `allowedTransitions`, not a hardcoded list
- [ ] Require a `reason` in the cancel dialog — the API rejects a cancellation without one
- [ ] Treat a repeated status change as success (200), not an error
- [ ] Handle `409` on status change as "someone else changed it — reload"
- [ ] Send the **full** `countryCodes` list when editing a market; it replaces, not merges
- [ ] Do not offer "clear default" on a market — promote another instead
- [ ] Show `ORDERS_INVALID_TRANSITION.details.allowed` when a transition is refused
- [ ] Render `skuUnits[].allocation` distinctly — `HELD` is not `ALLOCATED`
- [ ] Paginate product SKU units (`skuPage`/`skuLimit`); editions can be large
- [ ] Never sum `performance.revenue` across currencies
- [ ] Require a comment in the reject dialog — the API rejects without one
- [ ] Use `canDecide`/`blockedReason` to enable the approve/reject buttons
- [ ] Default the media browser to `archived=live`
- [ ] Mint editions over 1000 units in batches — the inline `skus.count` cap is 1000
- [ ] Test optional SKU blocks with `'tag' in sku`, never against a role name
- [ ] Render an absent SKU block as *nothing* — absent ≠ `null` ([sku-api.md 6](sku-api.md))
- [ ] Bind tags through the manifest endpoint, not at mint time, for any real edition ([sku-api.md 3a](sku-api.md))
- [ ] Always send `Content-Type: application/json` — its absence now returns `400 BODY_REQUIRED`
- [ ] Call `PUT /admin/products/:id/images` after a reorder; re-render from its response
- [ ] Add a `prices` block to every existing create call — it is now required
- [ ] Never send `currency` on a price; it comes from the market
- [ ] Send money as decimal strings, never floats
- [ ] Fetch the brand and artist pickers from `/admin/organizations` and `/admin/artists` — hard-coded uuids are seed-only and break outside dev
- [ ] Show `isSystem: true` roles as read-only
- [ ] Default the Team list to `internalOnly=true`
- [ ] Refetch the team after assigning a role; grants are cached briefly
