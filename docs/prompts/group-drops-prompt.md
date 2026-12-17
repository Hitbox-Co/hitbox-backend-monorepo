# Prompt: boxes (group drops) in the admin panel and the app

Paste the part you need into the frontend session. Backend reference: `docs/products/group-drops.md`.

---

## Part 1: Admin panel (HitBox admins only)

Build box management in the drops area of the admin panel.

**Create a box**
- Add a "New box" button next to "New drop". It is visible only with `drop:manage` at global scope.
- Form fields:
  - name, description, category, release window
  - **number of boxes** (`totalSupply`)
  - market prices
  - gallery images
- **Parts picker**:
  - Search drops and add them, each with a quantity (1–5).
  - Reorder by drag.
  - Require at least 2 units in total.
  - Never offer archived drops or other boxes.
  - Show each part's organization. If the user picks parts from two organizations, show the error `PRODUCTS_GROUP_MIXED_ORGANIZATIONS` inline.
- On submit, send `POST /api/v1/admin/products/groups` with `{ name, description, category, totalSupply, releaseStart, releaseEnd, prices, images, parts: [{ dropId, quantity }] }`.
- Show `PRODUCTS_GROUP_PART_INVALID` per part, using `details.problems[]`. Each entry has `{ dropId, problem: NOT_FOUND | ARCHIVED | IS_A_BOX | SELF }`.

**Box detail**
- `GET /api/v1/admin/products/:id`, where `kind === "GROUP"`:
  - Show a "Box" badge.
  - Show a **Contents** card listing `parts`: image, name, ×quantity, and "sizes: M, L" from `variants`.
  - Show a **Boxes** card with `boxes.sold`, `boxes.held`, `boxes.remaining` out of `totalSupply`.
- Hide the parts of the drop screen a box does not have:
  - units / mint
  - variants
  - drop type
  - collection
  - drop content tab
- **Edit contents**:
  - Send `PUT /api/v1/admin/products/:id/parts` with the same picker.
  - Enable it only while `status` is DRAFT or REJECTED. Otherwise show "Contents are locked once the box is in review"; the API answers `PRODUCTS_GROUP_PARTS_LOCKED`.
- Prices, images, submit for review and publish use the normal drop screens and calls.
- When publish fails with `PRODUCTS_PUBLISH_BLOCKED` and `details.field = "parts"`:
  - list `details.problems`, each `{ name, problem: NO_UNITS | ARCHIVED }`
  - link each one to that part's drop page

**Orders**
- In order detail, group the lines that share a `group.key` under one row: "{group.name} ×{group.quantity}", with the part lines indented beneath.
- Refunds stay per line.

---

## Part 2: Mobile app (buyer)

**Drop page.** When `kind === "GROUP"`:
- Show a **"What's in the box"** list from `parts`: image, name, ×quantity.
- For every part with `variants`, show a size picker. Disable Add to cart and Buy until every such part has a pick.

**Cart and checkout.**
- Add to cart with `POST /cart` `{ productId: boxId, parts: [{ productId: partId, variantId }] }`.
- The cart row shows the box with "Tee: M" under it, from `item.parts`.
- Send `checkoutItems` from `GET /cart` as they are to `POST /checkout/quote` and `POST /checkout`; they already carry `parts`.
- In the quote, a box is one line. Show its price, its shipping and the tax. `lines[i].parts` is the split, if you want a breakdown.
- Errors to handle:
  - `ORDERS_GROUP_VARIANT_REQUIRED`: ask for the missing size (`details.partId`).
  - `ORDERS_OUT_OF_STOCK` when `details.productId` is the box: "Sold out".
  - `ORDERS_OUT_OF_STOCK` when it is a part: "{part} in this size is sold out; try another size".

**Orders.**
- Draw the lines that share `group.key` as one "{group.name} ×{group.quantity}" row with the parts under it.
- Each part still has its own NFC claim and its own refund button.

**Done when**
- [ ] An admin can create a box, edit its contents in DRAFT, submit it, and publish it after approval.
- [ ] A buyer can pick sizes, add the box to the cart, quote it, pay, and see one box row in their order.
- [ ] Both apps show sold-out and missing-size errors clearly.
