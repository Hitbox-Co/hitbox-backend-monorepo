# Masked drop read (`drop:read:masked`)

`HITBOX_CONTENT_MANAGER` reads drops through **`drop:read:masked`** instead of `drop:read:global`. It reaches every drop, like `:global`, but at **MASKED** visibility: the catalog record and its content, without sales, stock, supplier or pricing data. Content work needs the drop and its units, not the drop's commerce data, and the console can now hide what the role doesn't use.

Nothing checks a role name. Routes and fields ask for a **visibility**, and any role holding `drop:read:masked` gets the same treatment.

Catalog entry: `drop:read:masked`: "View any drop's catalog record and content, without sales, stock, supplier or pricing data."

## How it is enforced

| Where | Mechanism |
|---|---|
| Route guard | `requirePermission(capability, { minVisibility: 'FULL' })` ([require-permission.middleware.ts](../../packages/access-control/src/middleware/require-permission.middleware.ts)). The engine picks the most revealing grant that reaches the record; if that grant reveals less than `FULL`, the request is refused with **403 `AUTHZ_FORBIDDEN`**, the guard's usual code. Works the same in `requireAnyPermission`. |
| Drop detail | The controller passes the matched grant's visibility (`req.authz.visibility`) to `buildProductDetailAccess`. Below `FULL`, `commerceVisible` is false and the service omits the fields listed below. |
| Dashboard | `seesFull(view, 'drop')` / `requireFullSection(view, 'drop')` in [dashboard-access.ts](../../packages/dashboard/src/domain/dashboard-access.ts), from the resolved `drop` grant. |
| Supply service | `operatorGrade` discards a MASKED `drop` grant, so `buildSupplyAccess` gives no consignment access. This backs up the route guard. |

**Omitted means absent**: the key is not in the JSON at all. It is never `null`.

`drop:read:public` (every account holds it through `BUYER_COLLECTOR`) is also below `FULL`. It is refused by the same guard option and masked the same way. Before this change a signed-in buyer could read `GET /admin/products/:id/prices` and `GET /admin/drop-types` through it.

## Refused for a masked reader (403 `AUTHZ_FORBIDDEN`)

The Drop Manager and System Admin are unaffected. (The Drop Manager's sales figures are governed separately: [drop-sales-visibility.md](drop-sales-visibility.md).)

| Route | Why |
|---|---|
| `GET /admin/supply/vendors`, `GET /admin/supply/vendors/:vendorId` | Supplier directory |
| `GET /admin/supply/batches`, `GET /admin/supply/batches/:batchId` | Consignments (incoming stock) |
| `GET /admin/dashboard/demand-signals` | Product demand |
| `GET /admin/dashboard/supply` | Consignment list |
| `GET /admin/drop-types`, `GET /admin/drop-types/:code` | Drop-creation configuration |
| `GET /admin/products/:id/prices` | Carries `costOfGoods`, i.e. margin |

## Still reachable

| Route | Gate |
|---|---|
| `GET /admin/dashboard/products` (Drops list) | `drop` at any visibility; rows lose `complianceStatus` |
| `GET /admin/products/:id` (drop detail) | `drop:read`; commerce fields omitted (below) |
| `GET /admin/products/:id/parts` | `drop:read` |
| Drop content, rewards, and the exclusive-content unit picker (`/admin/rewards/drop-content`, `/admin/rewards/drops/:dropId/content…`, `/admin/rewards/drops/:dropId/units`) | `content-unlock:manage`, platform-wide; unchanged |
| Media (`/admin/media…`) | `assets-documents-upload:*`; unchanged |

The SKU routes (`/admin/skus`, `/admin/products/:productId/skus`) need `collectible-instance:read`. The Content Manager holds only `collectible-instance:update:global` and was already refused there. The unit picker reads units through the content module's `/drops/:dropId/units`.

## Fields omitted for a masked reader

### `GET /admin/products/:id`

- Top level: `complianceStatus`, `purchaseLimit`, `oddsDisclosureRef`, `price`, `boxes` (boxes are not even counted).
- `performance`: `orders`, `ordersByStatus`, `revenue`, `wishlists`, `resaleActive`, `reservedHeld`, `reservedCommitted`.
- **Kept:** `totalSupply` and `performance.skuTotal`, because exclusive content picks units by serial number 1…`totalSupply`. Claim counts follow claim visibility as before, and the `skuUnits` page is unchanged.

### `GET /admin/dashboard/products`

- Each row: `complianceStatus`.

### `GET /admin/dashboard` (overview)

- `products` holds `total` and `new` only. The per-status breakdown is omitted (`draft`, `submitted`, `inReview`, `approved`, `rejected`, `published`, `active`, `ended`, `archived`: the chips behind Draft / Submitted / In review). So is `inventory` (reserved, committed, claimed, available per drop), which is stock data.
- The overview has no list of withheld sections for any caller. Sections a caller can't see are absent.
- `finance` stays absent without `payment-royalty:read`, as before.

## Rollout

- The role catalog change lands in code. The data migration `20261221100000_content_manager_masked_drop_read` adds the `drop:read:masked` permission, grants it to the system `HITBOX_CONTENT_MANAGER` role, and removes that role's `drop:read:global`. Assignments point at the role, so every existing content-manager assignment moves with it, and no `RoleAssignment` row changes. `pnpm db:seed:authz` reaches the same state from the code catalog. Both are idempotent.
- Operator-defined roles that hold `drop:read:global` are not touched.
- A migration or seed run does not broadcast a cache invalidation, so a content manager who is signed in keeps the old grant until the authorization cache expires it: within about a minute (Redis 60 s, in-process 15 s).

Tests: `packages/access-control/tests/masked-drop-read.test.ts`, `packages/products/tests/masked-drop-read.test.ts`, `packages/supply/tests/masked-drop-read.test.ts`, `packages/dashboard/tests/masked-drop-read.test.ts`.
