# Drop sales visibility

Running a drop does not entitle a caller to know how it sells. `HITBOX_DROP_MANAGER` holds `drop:manage:global` but no `order` and no `payment-royalty` grant, so responses about a drop leave out its orders and its money.

Nothing checks a role name. The rules are two functions in [drop-sales-visibility.ts](../../packages/shared/utils/drop-sales-visibility.ts), used by both the drop detail and the dashboard.

| Figures | Needs one of |
|---|---|
| Sales: orders, reservations, resale listings, wishlists | `order:read` / `order:manage` wider than `:own`, or `reports-dashboards:read:own` (an artist's own performance) |
| Money: revenue | any `payment-royalty:read` / `manage` |

`order:read:own` never counts. It is a buyer reading their own purchases, and every provisioned account holds it.

## What is omitted

Omitted means the key is absent, never `null`.

| Response | Without a sales grant | Without a money grant |
|---|---|---|
| `GET /admin/products/:id` | `performance.orders`, `ordersByStatus`, `reservedHeld`, `reservedCommitted`, `resaleActive`, `wishlists`; `boxes.sold`, `boxes.held` | `performance.revenue` |
| `GET /admin/dashboard` | `products.inventory[]` rows are `productId`, `name`, `totalSupply`, `available` only | `finance` and `payments`, as before |

Kept: `performance.skuTotal`, `claimed`, `unclaimed`, `totalSupply`, `boxes.remaining`, the price and the status counts.

`totalSupply - available` still says how many units are spoken for. That is accepted: the Drop Manager needs both figures to plan stock.

`GET /admin/dashboard/demand-signals` still returns wishlist counts to a full drop reader. It is the Product demand page, which the Drop Manager keeps.

## Who changes

| Role | Change |
|---|---|
| `HITBOX_DROP_MANAGER` | Loses both groups |
| `BRAND_EMPLOYEE` | Loses `performance.revenue`. The role is defined as having no monetary figures |
| `HITBOX_SYSTEM_ADMIN`, `BRAND_ADMIN`, `ARTIST` | None |
| `HITBOX_CONTENT_MANAGER` | None: already masked ([masked-drop-read.md](masked-drop-read.md)) |

## The dashboard ignores `order:read:own`

The dashboard used to treat `order:read:own` as access to its order sections, but its queries filter by organization, never by buyer. A Drop Manager whose account also held the default buyer role therefore got the `orders`, `refunds`, `markets` and `operations` sections and the order list for the whole platform. `buildAccess` now drops an own-scoped `order` grant, so those sections are absent and `/admin/dashboard/orders` and `/resale` answer 403.

No migration or seed is needed: no grant changed.

Tests: `packages/products/tests/drop-sales-visibility.test.ts`, `packages/dashboard/tests/drop-sales-visibility.test.ts`.
