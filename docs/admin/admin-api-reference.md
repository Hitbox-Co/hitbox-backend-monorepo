# HitBox Admin API — Frontend Reference

> **Naming (v3.1 / v3.1.1).** `Product` / `ProductVariant` / `ProductPrice` /
> `ProductImage` / `ProductClaim` / `ProductHistory` are now `Drop` /
> `DropVariant` / `DropPrice` / `DropImage` / `SkuClaim` / `SkuHistory` — in
> Prisma **and in the database**, as of v3.1.1. So a `Product…` mentioned below
> is the old name of a table that has since been renamed; substitute from that
> list. **No route, request or response changed.** The full mapping is in
> [schema-v3.1-changes.md](../schema-v3.1-changes.md).

> Everything a frontend needs to build the admin surface: endpoints, query
> parameters, response shapes, per-role differences, and error handling.
>
> Written to be handed to a frontend engineer directly. Response examples are
> the **real** shapes this backend emits, not illustrations.
>
> **Building against the admin console designs?** Start with
> [admin-console-api.md](admin-console-api.md) — the same endpoints organised
> one section per screen, with the design-to-field mapping and the known gaps.
> The administrative **write** surface (markets, orders, products, releases,
> roles, team) is in [admin-write-apis.md](admin-write-apis.md).
> Product upload, request-format rules (and `422` troubleshooting), market
> pricing, the image gallery, and the brand/artist pickers:
> [product-upload-api.md](product-upload-api.md).
> Drop types (T-Shirt, Card, Poster…), variant rules, color swatches and
> generating a drop's variants:
> [drop-types-and-variants.md](drop-types-and-variants.md).
> Artists editing their own profile (name, handle, bio, genre, avatar, cover):
> [../artist/artist-profile-api.md](../artist/artist-profile-api.md).
> Packing orders — scanning the physical unit (NFC tag) that goes into each
> parcel: [../orders/order-unit-assignment-api.md](../orders/order-unit-assignment-api.md).
> Minting SKU units, NFC tag manifests, and per-role unit visibility:
> [sku-api.md](sku-api.md).
> Editing units afterwards — trust flags, tag lifecycle, archival, batch edits
> and the full inventory filter set:
> [sku-inventory-management.md](sku-inventory-management.md).
> The physical supply chain upstream of all of it — vendors, consignment
> intake, the NFC chip inventory and the supply/inventory metrics rollup:
> [supply-inventory-api.md](supply-inventory-api.md). Vendor sign-in (invite
> vendor users, assign drops, the `/api/v1/vendor` portal):
> [../vendor/](../vendor/README.md).
> **How a drop gets approved — who signs it off, the legal compliance
> tickmark, rejection notes, reopening, and the drops that skip review
> entirely: [drop-approval-lifecycle.md](drop-approval-lifecycle.md).**
> Session handling and the Clerk flow are in
> [authentication.md](authentication.md).
>
> Related: [authorization architecture](../authorization/authorization-architecture.md)
> (how permissions work), [database architecture](../database-architecture.md).

---

## 1. The one thing to understand first

**There are no per-role endpoints.** There is no `/order-manager/*`, no
`/finance-admin/*`. Every admin calls the *same* URLs, and the backend decides
what comes back from their permissions.

That has one consequence the UI must handle correctly:

> **A section the caller cannot see is OMITTED from the JSON — not empty, not
> zero, not null.**

```jsonc
// HITBOX_ORDER_MANAGER — no `finance` key at all
{ "period": {...}, "summary": {...}, "orders": {...}, "operations": {...} }

// HITBOX_SYSTEM_ADMIN — same request, same URL
{ "period": {...}, "summary": {...}, "orders": {...}, "finance": {...}, ... }
```

So render with `if ('finance' in response)`, never `if (response.finance?.total > 0)`.
`{ "revenue": 0 }` would mean "no revenue this month"; a missing key means
"you are not allowed to see revenue". Those must look different in the UI.

**Build the navigation from `GET /api/v1/authz/me`,** not from a hardcoded
role→menu map. Hardcoding role names in the frontend re-introduces exactly the
coupling the backend removed.

---

## 2. Conventions

| | |
|---|---|
| Base URL | `/api/v1` |
| Auth | `Authorization: Bearer <Clerk session JWT>` on every request |
| Content type | `application/json` |
| Dates | ISO 8601 UTC (`2026-09-11T13:45:00.000Z`) |
| Money | **Always** an object keyed by currency: `{ "USD": "84210.00" }` |
| Pagination | `?page=1&limit=20` (max `limit` 100) |

### Money is never a number

```jsonc
"grossRevenue": { "USD": "84210.00", "INR": "1980000.00", "GBP": "9120.00" }
```

Strings, because they come from Postgres `numeric` and a JavaScript float would
round a large INR figure. **Never sum across currencies in the UI** — the
backend deliberately doesn't, because there is no FX rate anywhere in the
system. Show one figure per currency, or let the user pick a currency.

An empty object `{}` means no money in that window — that is different from
the key being absent, which means no permission.

### Error envelope

Every non-2xx response:

```json
{ "error": { "code": "AUTHZ_FORBIDDEN", "message": "...", "details": null } }
```

| Status | Code | Meaning |
|---|---|---|
| 401 | `AUTH_UNAUTHENTICATED` | No / invalid session token |
| 401 | `AUTH_EMAIL_UNVERIFIED` | Session valid, email not verified |
| 403 | `AUTHZ_FORBIDDEN` | Caller lacks the capability |
| 403 | `SCOPE_MISMATCH` | `organizationId` outside the caller's scope |
| 404 | `NOT_FOUND` | Missing — **or** out of scope (deliberately identical) |
| 409 | `AUTHZ_ROLE_IN_USE` | Role still assigned; revoke assignments first |
| 422 | `VALIDATION_ERROR` | Zod failure; `details` carries field errors |
| 422 | `INVALID_RANGE` | `from` is not before `to` |
| 503 | `STORAGE_UNAVAILABLE` | Media storage not configured on this deploy |

---

## 3. `GET /api/v1/authz/me` — start here

The caller's own effective permissions. Call it once after login and drive the
whole menu from it.

```http
GET /api/v1/authz/me
```

```json
{
  "data": {
    "userId": "3f2a9b1c-...",
    "permissions": [
      "audit-log:read:global",
      "buyer-profile:manage:global",
      "drop:manage:global",
      "order:manage:global",
      "payment-royalty:manage:global"
    ],
    "roles": [
      { "roleId": "r-1...", "roleName": "HITBOX_SYSTEM_ADMIN", "organizationId": null }
    ]
  }
}
```

Permission keys are `resource:action:scope`. To decide whether to show the
revenue tab: `permissions.some(p => p.startsWith('payment-royalty:'))` — never
`roles.includes('HITBOX_FINANCE_ADMIN')`.

`organizationId` is non-null for brand-scoped roles; a user can hold several
roles at different scopes at once.

---

## 4. Dashboard

### `GET /api/v1/admin/dashboard`

The main aggregate. One call, many sections.

| Param | Type | Notes |
|---|---|---|
| `period` | `week` \| `month` \| `year` \| `custom` | Default `month` |
| `from`, `to` | ISO date | Required when `period=custom`. Half-open: `>= from`, `< to` |
| `organizationId` | uuid | **Filter only** — narrows within the caller's scope; 403 outside it |
| `marketId` | uuid | Filter only, same rule |

#### Which permission produces which section

| Section | Requires | Notes |
|---|---|---|
| `summary` | — | Projection of the sections below; only contains cards you can see |
| `users` | `buyer-profile:read` and/or `employee-role-mgmt:read` | Two halves: buyer counts vs. `newAdmins`/`totalAdmins` |
| `orders` | `order:read` | `order:read:own` (a buyer's own purchases) does not count, here or in any other `order:read` row |
| `finance` | `payment-royalty:read` | |
| `payments` | `payment-royalty:read` | |
| `refunds` | `order:read` (counts) | `amount` added only with `payment-royalty:read` |
| `markets` | `reports-dashboards:read` + order or buyer access | Re-slice of data you can already see |
| `products` | `drop:read` | Includes an inventory preview (10 products). Artists: see below. Masked drop reader (`drop:read:masked`): `total` and `new` only: no per-status counts, no inventory ([masked-drop-read.md](../authorization/masked-drop-read.md)). Without an order grant (the Drop Manager), inventory rows are `productId`, `name`, `totalSupply`, `available` only ([drop-sales-visibility.md](../authorization/drop-sales-visibility.md)) |
| `content` | `content-unlock:read` | Artists: no `unlocksThisPeriod` |
| `artists`, `organizations` | `brand-artist-record:read` | |
| `operations` | `order:read` | `paymentsNeedingReview` added only with `payment-royalty:read` |
| `provenance` | `nfc-tag-claim:read` or `collectible-instance:read` | Never returned to an artist. `cases` is organization-filtered (via the case's unit) for any non-global caller |
| `paymentGatewayConfig` | `payment-royalty:read` | `credentialsRef` is **never** returned |
| `activity` | `audit-log:read` | Latest 20; paginate via `/activity` |

#### Full response — `HITBOX_SYSTEM_ADMIN`

Returns 16 keys: `period`, `summary`, `users`, `orders`, `finance`, `payments`,
`refunds`, `markets`, `products`, `content`, `artists`, `organizations`,
`operations`, `provenance`, `paymentGatewayConfig`, `activity`.

```jsonc
{
  "period": { "type": "month", "from": "2026-08-12T00:00:00.000Z", "to": "2026-09-12T00:00:00.000Z" },

  "summary": {
    "totalUsers": 48213, "newUsers": 1284, "adminUsers": 23,
    "totalOrders": 18420, "newOrders": 640, "totalProducts": 340,
    "grossRevenue": { "USD": "84210.00", "INR": "1980000.00" },
    "netRevenue":   { "USD": "71040.50", "INR": "1702000.00" },
    "refunds":      { "USD": "3200.00" },
    "profit":       { "USD": "22110.00" }
  },

  "users": {
    "total": 48213, "new": 1284, "active": 46102, "inactive": 2111,
    "newAdmins": 23, "totalAdmins": 142,
    "growthPercentage": 12.4,          // null when the previous window was empty
    "trend":    [{ "date": "2026-08-12", "users": 38 }],
    "byMarket": [{ "marketId": "5a9e...", "code": "IN", "name": "India", "users": 21032, "newUsers": 640 }]
  },

  "orders": {
    "total": 18420, "new": 640, "growthPercentage": 8.1,
    "pendingPayment": 84, "paid": 120, "processing": 210, "shipped": 340,
    "delivered": 17400, "cancelled": 220, "refunded": 166,
    "trend":    [{ "date": "2026-08-12", "orders": 19 }],
    "byMarket": [{ "marketId": "5a9e...", "orders": 8200, "newOrders": 310 }]
  },

  "finance": {
    "grossRevenue":     { "USD": "84210.00" },   // Order.amount
    "collectedRevenue": { "USD": "81900.00" },   // SUCCEEDED payments
    "refundedAmount":   { "USD": "3200.00" },    // PROCESSED refunds only
    "netRevenue":       { "USD": "78700.00" },   // collected − refunded
    "costOfGoods":      { "USD": "34200.00" },
    "gatewayFees":      { "USD": "2380.00" },
    "royalties":        { "USD": "19010.00" },
    "profit":           { "USD": "23110.00" }    // net − COGS − fees − royalties
  },

  "payments": {
    "successful": 612, "pending": 14, "initiated": 3, "failed": 9, "needsReview": 5,
    "amount": { "USD": "81900.00" }
  },

  "refunds": {
    "requested": 210, "awaitingReturn": 12, "approved": 30,
    "processed": 166, "rejected": 14,
    "amount": { "USD": "3200.00" }
  },

  "markets": [
    { "marketId": "5a9e...", "code": "IN", "name": "India", "currency": "INR",
      "users": 21032, "newUsers": 640, "orders": 8200, "newOrders": 310,
      "revenue": { "INR": "1980000.00" } }
  ],

  "products": {
    "total": 340, "new": 12,
    "draft": 12, "submitted": 4, "inReview": 3, "approved": 6, "rejected": 2,
    "published": 40, "active": 210, "ended": 55, "archived": 8,
    "inventory": [
      { "productId": "p-991...", "name": "Neon Drift #002", "totalSupply": 500,
        "reserved": 12, "committed": 8, "claimed": 310, "sold": 330, "available": 170 }
    ]
  },

  "content":  { "totalBundles": 88, "activeBundles": 74, "newBundles": 6,
                "unlocksThisPeriod": 1420, "avgAccessCount": 3.2 },
  "artists":  { "total": 512, "active": 470, "new": 8, "public": 390 },
  "organizations": { "total": 42, "byType": { "BRAND": 38, "ARTIST_INDIVIDUAL": 3, "HITBOX": 1 } },

  "operations": {
    "ordersPendingPayment": 84, "ordersProcessing": 210, "ordersAwaitingShipment": 96,
    "ordersShipped": 340, "ordersDelivered": 17400,
    "refundsAwaitingAction": 42, "paymentsNeedingReview": 5
  },

  "provenance": {
    "claimed":   { "UNCLAIMED": 4200, "CLAIMED": 12800, "FLAGGED": 6 },
    "lifecycle": { "BOUND": 4200, "ACTIVE": 12800, "DISPUTED": 3 },
    "resaleBlocked": 14, "tampered": 3,
    "cases": { "OPEN": 12, "INVESTIGATING": 4, "RESOLVED": 210 }
  },

  "paymentGatewayConfig": [
    { "id": "gc-1...", "scope": "PLATFORM", "gateway": "STRIPE", "isDefault": true,
      "status": "ACTIVE", "organizationId": null,
      "createdAt": "...", "updatedAt": "..." }
  ],

  "activity": [
    { "eventId": "e91a...", "occurredAt": "2026-09-10T14:02:00.000Z",
      "type": "order.refund.approved", "actorId": "u-772...",
      "actorRoleSnapshot": "HITBOX_FINANCE_ADMIN",
      "resourceType": "RefundRequest", "resourceId": "r-441...",
      "actionResult": "SUCCESS", "severity": "INFO" }
  ]
}
```

> `activity[].actorRoleSnapshot` is the role the actor held **at the time**.
> Render that, not their current roles — a since-revoked Finance Admin's past
> approval must still read "Finance Admin approved this".

#### Same request — `HITBOX_ORDER_MANAGER`

Returns 8 keys: `period`, `summary`, `users`, `orders`, `refunds`, `markets`,
`operations`, `provenance`.

```jsonc
{
  "period": { ... },
  "summary": { "totalUsers": 48213, "newUsers": 1284, "totalOrders": 18420, "newOrders": 640 },
  "orders": { ...same shape as above... },
  "refunds": { "requested": 210, "awaitingReturn": 12, "approved": 30,
               "processed": 166, "rejected": 14 },          // no "amount"
  "operations": { "ordersPendingPayment": 84, "ordersProcessing": 210,
                  "ordersAwaitingShipment": 96, "ordersShipped": 340,
                  "ordersDelivered": 17400, "refundsAwaitingAction": 42 }
                                                            // no "paymentsNeedingReview"
}
```

Absent entirely: `finance`, `payments`, `paymentGatewayConfig`, `products`,
`content`, `artists`, `organizations`, `activity`. The summary carries no
revenue or profit cards. **This is the canonical example** — an Order Manager
sees "166 refunds processed" but never the refunded amount.

#### Same request — `HITBOX_FINANCE_ADMIN`

Returns 9 keys: `period`, `summary`, `orders`, `finance`, `payments`,
`refunds`, `markets`, `operations`, `paymentGatewayConfig`.

Summary carries `grossRevenue`, `netRevenue`, `profit`, `refunds`,
`totalOrders`, `newOrders` — but no `totalUsers` (no `buyer-profile` grant) and
no `totalProducts` (no `drop` grant). Absent: `users`, `products`, `content`,
`artists`, `provenance`, `activity`.

#### Technical roles

`HITBOX_PLATFORM_ENGINEER` and `HITBOX_FULL_STACK_ENGINEER` hold no
BUSINESS-domain permission, so they receive `{ "period": ..., "summary": {} }`
and nothing else. They are not dashboard users — build them a separate ops
console if one is needed.

### Sub-endpoints

Same auth and scope rules; each returns **one** section, paginated. Because
there is no surrounding payload, a caller without the permission gets **403**
here rather than an omitted key.

```http
GET /api/v1/admin/dashboard/users?period=month
GET /api/v1/admin/dashboard/orders?period=month&status=SHIPPED&marketId=...&page=1&limit=50
GET /api/v1/admin/dashboard/finance?period=year
GET /api/v1/admin/dashboard/markets?period=month
GET /api/v1/admin/dashboard/products?status=ACTIVE&artistId=...&q=tee&page=1&limit=50
GET /api/v1/admin/dashboard/release-approvals?status=PENDING
GET /api/v1/admin/dashboard/provenance?caseType=CLONED&status=OPEN
GET /api/v1/admin/dashboard/supply?vendorId=...
GET /api/v1/admin/dashboard/resale?status=ACTIVE
GET /api/v1/admin/dashboard/activity?severity=CRITICAL&page=1&limit=50
GET /api/v1/admin/dashboard/demand-signals
```

| Endpoint | Requires | Envelope |
|---|---|---|
| `/users` | `buyer-profile:read` | `{ "data": {...} }` |
| `/orders` | `order:read` | `{ page, limit, total, items[] }` |
| `/finance` | `payment-royalty:read` | `{ "data": {...} }` |
| `/markets` | `reports-dashboards:read` | `{ "data": [...] }` |
| `/products` | `drop:read` | `{ page, limit, total, items[] }`. Rows omit `complianceStatus` for a masked drop reader. `artistId` lists one artist's drops in every status ([artist-admin-api.md 9](../artist/artist-admin-api.md)) |
| `/release-approvals` | `release-approval:read` | `{ page, limit, total, items[] }` |
| `/provenance` | `nfc-tag-claim:read` | `{ page, limit, total, summary, items[] }` |
| `/supply` | `drop:read` at FULL visibility (masked reader → 403) | `{ page, limit, total, items[], activeVendors }` |
| `/resale` | `order:read` | `{ page, limit, total, counts, items[] }` |
| `/activity` | `audit-log:read` | `{ page, limit, total, items[] }` |
| `/demand-signals` | `drop:read` at FULL visibility (masked reader → 403) | `{ "data": [...] }` |

#### `/orders` item — fields vary by permission

```jsonc
{
  "id": "o-1...", "status": "SHIPPED", "quantity": 1,
  "marketId": "5a9e...", "organizationId": "org-1...",
  "productId": "p-991...", "skuId": "sku-402...",
  "placedAt": "...", "shippedAt": "...", "deliveredAt": null,

  "amount": "129.00", "currency": "USD",   // only with payment-royalty:read
  "buyerId": "3f2a9b1c-..."                // only with buyer-profile:read;
                                           // truncated to "3f2a9b1c…" unless FULL visibility
}
```

#### `/release-approvals` item

```json
{
  "id": "ra-1...", "productId": "p-991...", "status": "PENDING", "version": 2,
  "comment": null, "complianceStatus": "PENDING", "oddsDisclosureRef": null,
  "decidedAt": null, "createdAt": "2026-09-08T10:00:00.000Z",
  "product": { "name": "Neon Drift #002", "isAgeSpecific": false, "minimumAge": null, "status": "SUBMITTED" }
}
```

Surface `isAgeSpecific`, `minimumAge` and `oddsDisclosureRef` prominently —
they are the compliance sign-off the approver is accountable for.

#### `/provenance` item

```json
{
  "id": "sc-118...", "caseType": "CLONED", "status": "INVESTIGATING",
  "tagId": "04A2FE...", "skuId": "sku-402...",
  "reporterId": "u-556f21…", "description": "...", "resolvedAt": null,
  "createdAt": "2026-09-09T08:30:00.000Z",
  "sku": { "tagLifecycleState": "DISPUTED", "tamperStatus": "counter_regression", "claimedStatus": "FLAGGED" }
}
```

---

## 5. Authorization administration

One generic set of endpoints. There is no per-role admin screen — you build
*one* role editor and *one* assignment screen.

| Method | Path | Requires |
|---|---|---|
| `GET` | `/api/v1/admin/authz/permissions` | `employee-role-mgmt:read` |
| `GET` | `/api/v1/admin/authz/roles` | `employee-role-mgmt:read` |
| `GET` | `/api/v1/admin/authz/roles/:roleId` | `employee-role-mgmt:read` |
| `POST` | `/api/v1/admin/authz/roles` | `employee-role-mgmt:manage` |
| `PATCH` | `/api/v1/admin/authz/roles/:roleId` | `employee-role-mgmt:manage` |
| `DELETE` | `/api/v1/admin/authz/roles/:roleId` | `employee-role-mgmt:manage` |
| `GET` | `/api/v1/admin/authz/team` | `employee-role-mgmt:read` |
| `GET` | `/api/v1/admin/authz/users/:userId/roles` | `employee-role-mgmt:read` |
| `POST` | `/api/v1/admin/authz/users/:userId/roles` | `employee-role-mgmt:assign` |
| `DELETE` | `/api/v1/admin/authz/users/:userId/roles/:roleId` | `employee-role-mgmt:delete` |
| `GET` | `/api/v1/admin/authz/invitations` | `employee-role-mgmt:read` |
| `POST` | `/api/v1/admin/authz/invitations` | `employee-role-mgmt:assign` |
| `POST` | `/api/v1/admin/authz/invitations/:invitationId/revoke` | `employee-role-mgmt:delete` |

### `GET /admin/authz/permissions?shape=grouped` (default)

Render this as a checkbox tree. **Never show raw permission strings as the
primary UI** and never let an admin type one — the backend rejects anything
not in this catalog.

```json
{
  "data": [
    {
      "resource": "ORDER", "group": "Orders", "domain": "BUSINESS",
      "permissions": [
        { "key": "order:read:own",     "actionLabel": "Read",   "scopeLabel": "Own records",
          "description": "View your own orders." },
        { "key": "order:refund:global","actionLabel": "Refund", "scopeLabel": "Platform-wide",
          "description": "Issue a refund on any order." }
      ]
    }
  ],
  "meta": { "shape": "grouped" }
}
```

Add `?domain=TECHNICAL` to filter. Use `?shape=flat` for a plain list.

### `POST /admin/authz/roles`

```json
{
  "name": "BRAND_CONTENT_EDITOR",
  "displayName": "Brand Content Editor",
  "entityGroup": "brand_artist",
  "domain": "BUSINESS",
  "permissions": ["content-unlock:manage:organization", "drop:manage:organization"]
}
```

`name` must be `SCREAMING_SNAKE_CASE`. **Every permission must be same-domain
as the role** — mixing BUSINESS and TECHNICAL returns 400
`AUTHZ_DOMAIN_VIOLATION` with the offending keys in `details`. The UI should
filter the permission tree to the selected domain so this is unreachable.

Roles returned with `"isSystem": true` are the 12 seeded platform roles: their
permissions cannot be edited and they cannot be deleted (403
`AUTHZ_ROLE_IMMUTABLE`). Deactivating one via `PATCH { "isActive": false }` is
allowed. Render them read-only.

### `GET /admin/authz/team`

Everyone holding at least one live role — the Team screen. One row per person,
with their roles nested; a person holding two roles appears **once**, not twice.

| Param | Type | Notes |
|---|---|---|
| `search` | 1–100 chars | Matches full name, email or handle, case-insensitively |
| `page` | int ≥ 1 | Default `1` |
| `limit` | int 1–100 | Default `20` |

```json
{
  "page": 1, "limit": 20, "total": 142,
  "items": [
    { "userId": "3f2a9b18-1c4d…", "fullName": "Ana Duarte", "handle": "ana",
      "email": "ana.duarte@hitbox.demo", "avatarUrl": null,
      "isActive": true, "joinedAt": "2026-02-15T00:00:00.000Z",
      "roles": [
        { "assignmentId": "ra-1…", "roleId": "r-1…", "name": "HITBOX_SYSTEM_ADMIN",
          "displayName": "System Admin", "domain": "BUSINESS",
          "scopeType": "GLOBAL", "organizationId": null,
          "grantedAt": "2026-02-15T00:00:00.000Z" }
      ] }
  ]
}
```

"Team" means anyone carrying a live role — the admin population is defined by
grants, not by a flag on the user row. Revoked assignments and deactivated
roles are excluded.

The caller's organization reach is derived from **their own grants**, never
from the request: a globally-scoped administrator lists the whole team, while
an org-scoped one (Brand Admin) sees only people assigned within their
organizations. There is no `organizationId` parameter, deliberately.

### `POST /admin/authz/users/:userId/roles`

```json
{ "roleId": "r-1...", "scopeType": "ORGANIZATION", "organizationId": "org-1..." }
```

`scopeType` is optional — it defaults to the role's natural scope
(`brand_artist` → ORGANIZATION, `end_user` → OWN, otherwise GLOBAL).
`organizationId` is required for ORGANIZATION and rejected for the others.

**Users hold multiple roles.** The UI must support a list, not a single-select
dropdown. Revoking is a soft delete — the assignment row survives for audit.

---

## 6. Media

Base: `/api/v1/admin/media`. All routes require `assets-documents-upload` at a
scope covering the asset's owner.

> Returns **503 `STORAGE_UNAVAILABLE`** on a deployment with no bucket
> configured (`MEDIA_S3_BUCKET` unset). Handle that before building against it.
> Bucket setup, CORS and policies: [media/s3-configuration.md](../media/s3-configuration.md).

### Upload is a two-step flow

File bytes never pass through the API.

```
1. POST /admin/media/upload-url   → { assetId, uploadUrl, storageRef, publicUrl }
2. PUT  <uploadUrl>               → the raw file, straight to S3 (5-min expiry)
```

**The asset is servable as soon as the PUT returns 200.** There is no scanner
and no processing delay in this deployment — do not build a "processing" state
or poll for `virusScanStatus: "CLEAN"`. New assets are created `SKIPPED`, which
is servable. See [media/s3-configuration.md 8](../media/s3-configuration.md).

#### `POST /admin/media/upload-url`

```json
{
  "assetType": "DROP_IMAGE",
  "fileName": "hero.jpg",
  "mimeType": "image/jpeg",
  "ownerType": "product",
  "ownerId": "p-991a2b3c-...",
  "sizeBytes": 482113
}
```

```json
{
  "assetId": "a-771f...",
  "uploadUrl": "https://hitbox-media-prod.s3.ap-south-1.amazonaws.com/drop-images/products/p-991.../a-771....jpg?X-Amz-...",
  "expiresIn": 300,
  "storageRef": "drop-images/products/p-991.../a-771....jpg",
  "bucket": "hitbox-media-prod",
  "publicUrl": "https://hitbox-media-prod.s3.ap-south-1.amazonaws.com/drop-images/products/p-991.../a-771....jpg"
}
```

Then `PUT` the bytes to `uploadUrl` with the **same** `Content-Type` you
declared — the signature is bound to it.

`publicUrl` is the permanent address of the object, and is non-null **only**
for `DROP_IMAGE` and `PROFILE_IMAGE` (the two anonymously readable prefixes).
Persist it after a successful PUT and render it directly — no per-render API
call. It is `null` for every other asset type; those need
`GET /:assetId/url` each time.

> ⚠ **`sizeBytes` is required** (`file.size` in a browser). It is checked
> against the cap *and* bound into the signature as `Content-Length`, and with
> no ingest worker behind the upload those are the only two size checks that
> exist — so a request without it is a `422`. The body you PUT must be exactly
> that many bytes or S3 returns `403 SignatureDoesNotMatch`.

| `assetType` | Valid `ownerType` | MIME types | Max size |
|---|---|---|---|
| `DROP_IMAGE` | `product` | jpeg, png, webp, gif | 15 MB |
| `PROFILE_IMAGE` | `user`, `artist` | jpeg, png, webp, gif | 15 MB |
| `EXCLUSIVE_CONTENT` | `product`, `collection` | images (jpeg, png, webp, gif), video (mp4, webm, quicktime), audio (mpeg, mp4/m4a, aac, wav, ogg, flac), pdf | 500 MB. Never public; signed links last 1 hour. Collection rewards: [collection-rewards.md](../content/collection-rewards.md) |
| `LEGAL_DOCUMENT` | `organization` | pdf | 25 MB |
| `SUPPLY_SPREADSHEET` | `vendor` | csv, xls, xlsx | 25 MB |
| `RETURN_EVIDENCE` | `order` | jpeg, png, webp, heic, heif | 15 MB — **not on this route** (422). Buyers upload return photos via `POST /refunds/evidence/upload-url`; see [order-payments-and-refunds-api.md §6.0](../orders/order-payments-and-refunds-api.md#60-placing-a-return--photos-and-description) |
| `OTHER` | any except `order` | any | 25 MB |

Return photos are listed by `GET /admin/media?assetType=RETURN_EVIDENCE` for
platform-wide media readers only — they carry no organization, so an
organization-scoped grant never reaches them. Show them to operators from the
refund detail (`evidence[]`) rather than the media library.

Errors: `UNSUPPORTED_MIME_TYPE`, `FILE_TOO_LARGE`, `INVALID_OWNER` (wrong owner
type for that asset type), `SCOPE_MISMATCH` (owner outside your organization) —
all returned *before* any URL is issued.

#### `GET /admin/media`

Params: `assetType`, `ownerType`, `ownerId`, `virusScanStatus`, `page`, `limit`.

```json
{
  "page": 1, "limit": 20, "total": 3120,
  "byType": { "DROP_IMAGE": 1840, "PROFILE_IMAGE": 1020, "EXCLUSIVE_CONTENT": 210 },
  "byScanStatus": { "CLEAN": 3080, "PENDING": 25, "INFECTED": 1, "SKIPPED": 14 },
  "items": [
    { "assetId": "a-771f...", "assetType": "DROP_IMAGE", "fileName": "hero.jpg",
      "storageRef": "drop-images/products/p-991.../a-771....jpg",
      "publicUrl": "https://hitbox-media-prod.s3.ap-south-1.amazonaws.com/drop-images/products/p-991.../a-771....jpg",
      "mimeType": "image/jpeg", "sizeBytes": 482113, "virusScanStatus": "SKIPPED",
      "productId": "p-991...", "collectionId": null, "organizationId": "org-1...",
      "artistId": null, "uploadedById": "u-220...",
      "archivedAt": null, "createdAt": "2026-09-05T12:00:00.000Z" }
  ]
}
```

`storageRef` is an S3 **key**, not a URL. Do not build a URL from it — use
`publicUrl`, which is `null` for private prefixes precisely so that a
hand-built URL can't accidentally publish one.

`virusScanStatus` is `SKIPPED` on everything uploaded under the current
deployment. `CLEAN` appears on older rows; both are servable. Treat the field
as historical, not as something to gate on.

#### `GET /admin/media/:assetId/url`

Works for both public and private assets. Public:

```json
{ "url": "https://hitbox-media-prod.s3.ap-south-1.amazonaws.com/drop-images/...",
  "expiresIn": null, "public": true }
```

Private:

```json
{ "url": "https://hitbox-media-prod.s3.ap-south-1.amazonaws.com/legal-documents/...?X-Amz-Signature=...",
  "expiresIn": 60, "public": false }
```

A client that just renders `url` needs no branching. When `expiresIn` is a
number, fetch it at render time and do not cache it; when it is `null` the URL
is permanent and can be stored.

**404 covers four cases identically** — not found, archived, out of scope, or
`PENDING`/`INFECTED` — so that asset ids from other organizations cannot be
probed.

For public assets the permission check governs who may *learn* the URL. The
object itself is anonymously readable by anyone holding it — keys are UUIDs
and the bucket grants no anonymous listing, but do not treat a
`drop-images/` object as confidential.

#### `DELETE /admin/media/:assetId`

Soft archive. The row and the S3 object both survive, because `ProductImage`
and `ContentBundleItem` reference the asset.

```json
{ "assetId": "a-771f...", "archivedAt": "2026-09-11T09:00:00.000Z" }
```

---

## 7. What each role sees — quick reference

Built from the **real seeded catalog**, verified against the running service.

| Role | Dashboard sections |
|---|---|
| `HITBOX_SYSTEM_ADMIN` | everything (16 keys) |
| `HITBOX_DROP_MANAGER` | summary, products (no sales figures, see [drop-sales-visibility.md](../authorization/drop-sales-visibility.md)), release-approvals, provenance, media |
| `HITBOX_CONTENT_MANAGER` | summary, content, products (`total`/`new` only: masked, see [masked-drop-read.md](../authorization/masked-drop-read.md)), media |
| `HITBOX_ORDER_MANAGER` | summary, users, orders, refunds (counts), markets, operations, provenance |
| `HITBOX_FINANCE_ADMIN` | summary, orders, finance, payments, refunds (+amounts), markets, operations, paymentGatewayConfig |
| `HITBOX_SUPPORT` | provenance (case queue), orders (masked) |
| `BRAND_ADMIN` | summary, orders, finance*, products, content, artists, media — **all scoped to their organization** |
| `BRAND_EMPLOYEE` | summary, orders, products, artists (read), media — org-scoped, **no finance** |
| `ARTIST` | summary, finance (own royalties), products, content, artists (own), media — products, units and content are **organization**-scoped (`drop` / `collectible-instance` / `content-unlock` are `:organization`), money and the artist record are `:own`. **Never claim status** — see below |
| `HITBOX_PLATFORM_ENGINEER` | **none** — TECHNICAL domain |
| `HITBOX_FULL_STACK_ENGINEER` | **none** — TECHNICAL domain |

\* Brand Admin's finance is `payment-royalty:read:organization` — their own
royalties, never platform margin.

**Artists never receive claim status.** A caller holding any
`brand-artist-record:*:own` grant and no `:global` grant on the resource read
(the ARTIST role; also a user who is both artist and brand admin) is
*claim-blind*: `products.inventory[]` has no `claimed` or `committed`, only
`sold` (= committed + claimed) next to `available`; there is no `provenance`
section and no `content.unlocksThisPeriod`. The same rule applies to the
product detail, SKU and artist content/reward endpoints
([sku-api.md](sku-api.md), [admin-console-api.md](admin-console-api.md)).
Brand admins, brand employees and staff are unaffected.

**Serialized units are gated separately**, and the answers are not the same as
the dashboard column above: a Drop Manager sees every unit but no NFC tag UID,
a Brand Admin sees their own units but no owner, Support sees real tags and
masked buyers, and the Order Manager, Content Manager and Finance Admin are
refused outright. The full matrix, with the reasoning and the two catalog gaps
it exposes, is in [sku-api.md 6](sku-api.md).

**The supply chain is gated separately again**, and differs from both columns
above: a Drop Manager sees every consignment and not one chip, Support and the
Order Manager see the chip inventory and no consignments, a brand sees
consignments ordered for their own drops but never the vendor directory, and
the Finance Admin — holding reporting but neither `drop` nor `nfc-tag-claim` —
receives a metrics envelope with every block gated away. The full matrix is in
[supply-inventory-api.md 3](supply-inventory-api.md).

> `HITBOX_DB_ADMIN` does not exist in this system. Database administration is a
> cloud/IAM concern, outside application authorization.

---

## 8. Frontend checklist

- [ ] Drive navigation from `/authz/me` permissions, never from role names
- [ ] Treat a **missing key** as "not permitted" and an **empty value** as "no data" — show them differently
- [ ] Render money per currency; never add `USD + INR`
- [ ] Handle `growthPercentage: null` (no baseline) distinctly from `0`
- [ ] Support multiple roles per user in the assignment UI
- [ ] Render the permission tree from `/admin/authz/permissions`; never free-text a permission
- [ ] Filter the permission tree by the role's `domain` when editing a role
- [ ] Show `isSystem: true` roles as read-only
- [ ] Always send `sizeBytes: file.size` when requesting an upload URL — it is required
- [ ] PUT with the exact `Content-Type` you declared, or S3 rejects the signature
- [ ] Store `publicUrl` for `DROP_IMAGE`/`PROFILE_IMAGE` and render it directly
- [ ] Re-fetch media URLs on render only when `expiresIn` is non-null (60s)
- [ ] Do **not** build a "processing" state — assets are servable on upload
- [ ] Use `actorRoleSnapshot` in the activity feed, not the actor's current roles

---

## 9. Known gaps

Worth knowing before you build against them:

1. **Demo data is seeded** (`pnpm db:seed:demo`) — all 53 tables, including 50
   users, 12 products across all nine `DropStatus` states, 100 SKUs, 60 orders
   in three currencies, refunds, support cases and audit events. The numbers in
   the examples above are illustrative, but the *shapes* are real and the
   endpoints return live figures. Re-running the seed is destructive and
   replaces all business data; it never touches the roles/permissions catalog.

   **Signing in needs a Clerk account.** The seeded admin
   (`admin@hitbox.demo`) carries a placeholder `clerkId`, because this backend
   stores no passwords — Clerk owns identity and the `User` row is only a local
   projection. Create the account in Clerk, then
   `pnpm db:link-admin -- <clerkUserId>` to attach it.
2. **Media S3 is unverified.** The registry logic, permission checks, key
   convention and public/private routing are tested; the presign calls have
   never run against a live bucket. Expect to smoke-test step 2 of the upload
   flow first — see [media/s3-configuration.md 11](../media/s3-configuration.md).
3. **There is no virus scanning.** No SQS, no scan worker, no scan callback.
   Assets are created `SKIPPED` and are servable immediately. The
   `virusScanStatus` field and its filter survive for existing rows and for a
   future scanner; do not gate the UI on them.
4. **`notifications` and `platformConfig` sections are not implemented.**
   `PLATFORM_CONFIG` is a TECHNICAL-domain resource in this system, and the
   dashboard is BUSINESS-domain — mixing them in one payload would break the
   domain boundary. They belong to a separate ops console.
5. **`supply` is gated on `drop:read`**, not on `OPS_DASHBOARD_INFRA` as the
   original matrix proposed, for the same domain reason. The dashboard's
   `supply` section remains a paginated consignment **list**; the vendor,
   consignment-intake, chip-inventory and metrics **APIs** are a separate
   surface under `/admin/supply` — see
   [supply-inventory-api.md](supply-inventory-api.md). Registering a chip
   manifest needs `NFC_TAG_UID_KEY` configured, or that one route answers 503.
6. **No CSV/export endpoints yet.** `reports-dashboards:export:global` exists in
   the catalog but nothing consumes it.
