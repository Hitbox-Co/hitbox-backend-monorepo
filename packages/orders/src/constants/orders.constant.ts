export const ORDERS_MODULE = 'orders' as const;

export const ORDERS_ERROR_CODES = {
    NOT_FOUND: 'ORDERS_NOT_FOUND',
    /** The requested status is not reachable from the order's current one. */
    INVALID_TRANSITION: 'ORDERS_INVALID_TRANSITION',
    /** PAID / REFUNDED are written by the payments pipeline, never by hand. */
    STATUS_NOT_SETTABLE: 'ORDERS_STATUS_NOT_SETTABLE',
    /** A paid order is cancelled by refunding it — that returns the money and frees the unit. */
    CANCEL_REQUIRES_REFUND: 'ORDERS_CANCEL_REQUIRES_REFUND',
    /** The drop is not on sale: wrong status, not open yet, or closed. */
    NOT_PURCHASABLE: 'ORDERS_NOT_PURCHASABLE',
    /** Every unit is sold or held by another checkout. */
    OUT_OF_STOCK: 'ORDERS_OUT_OF_STOCK',
    /** No active price row exists for the buyer's market. */
    NO_PRICE: 'ORDERS_NO_PRICE',

    // ── Boxes / group drops (docs/products/group-drops.md) ──────────────────
    /** A part of the box has variants and none was picked in `parts`. */
    GROUP_VARIANT_REQUIRED: 'ORDERS_GROUP_VARIANT_REQUIRED',
    /** `parts` names a drop that is not in the box, or was sent for a drop that is not a box. */
    GROUP_PART_INVALID: 'ORDERS_GROUP_PART_INVALID',

    // ── Cart (docs/mobile-app/cart-api.md) ──────────────────────────────────
    /** No cart item with that id belongs to the caller. */
    CART_ITEM_NOT_FOUND: 'ORDERS_CART_ITEM_NOT_FOUND',
    /** The variant does not belong to the drop, or is archived. */
    VARIANT_NOT_FOUND: 'ORDERS_VARIANT_NOT_FOUND',
    /** The cart already holds CART_MAX_ITEMS rows. */
    CART_FULL: 'ORDERS_CART_FULL',

    // ── Unit assignment (docs/orders/order-unit-assignment-api.md) ──────────
    /** The scanned tag / code / serial matches no unit. */
    UNIT_NOT_FOUND: 'ORDERS_UNIT_NOT_FOUND',
    /** The scanned unit is a different drop or variant than the order — wrong item picked. */
    WRONG_ITEM: 'ORDERS_WRONG_ITEM',
    /** The scanned unit can't be shipped: sold, held, claimed, inactive, blocked, untagged or tag not BOUND. */
    UNIT_UNAVAILABLE: 'ORDERS_UNIT_UNAVAILABLE',
    /** The order already has a confirmed unit; send `replace: true` to swap it. */
    UNIT_ALREADY_ASSIGNED: 'ORDERS_UNIT_ALREADY_ASSIGNED',
    /** The order is not waiting for a unit (not PAID / PROCESSING, or holds no stock). */
    NOT_ASSIGNABLE: 'ORDERS_NOT_ASSIGNABLE',
    /** Shipping an order whose unit was never scanned and confirmed. */
    UNIT_NOT_ASSIGNED: 'ORDERS_UNIT_NOT_ASSIGNED',
    /** A scan-first lookup found no order waiting for this unit's variant. */
    NO_WAITING_ORDER: 'ORDERS_NO_WAITING_ORDER',
    /** Two packers scanned at once and the other one won. */
    ASSIGN_CONFLICT: 'ORDERS_ASSIGN_CONFLICT',

    // ── Shipments (docs/orders/order-history-and-shipments.md) ───────────────
    /** SHIPPED is set by recording the shipment, which carries the tracking number. */
    SHIPMENT_REQUIRED: 'ORDERS_SHIPMENT_REQUIRED',
    /** The order is not ready to ship (not PROCESSING), or not shipped (for a correction). */
    NOT_SHIPPABLE: 'ORDERS_NOT_SHIPPABLE',
    /** A shipment is already recorded; correct it with PUT instead. */
    SHIPMENT_EXISTS: 'ORDERS_SHIPMENT_EXISTS',
    /** That carrier + tracking number is on another order. */
    TRACKING_IN_USE: 'ORDERS_TRACKING_IN_USE',
} as const;

/** The buyer's own-order actions (cancelling an unpaid order). Buyers hold it at `own` scope. */
export const ORDER_CREATE_CAPABILITY = 'order:create' as const;
/** Reading the order list and detail. */
export const ORDER_READ_CAPABILITY = 'order:read' as const;
/** Changing an order's status. Fulfilment is an operator action, not a global-only one. */
export const ORDER_WRITE_CAPABILITY = 'order:manage' as const;
/** Money fields (`amount`, `unitPrice`, `currency`) are gated separately. */
export const ORDER_MONEY_CAPABILITY = 'payment-royalty:read' as const;
/** Buyer identity (`buyerEmail`) is gated separately again. */
export const ORDER_BUYER_CAPABILITY = 'buyer-profile:read' as const;

export const ORDERS_DEFAULT_LIMIT = 20;
export const ORDERS_MAX_LIMIT = 100;

export const ORDER_EVENTS = {
    STATUS_CHANGED: 'orders.order.status-changed',
    /** A physical unit was scanned and confirmed for an order at packing. */
    UNIT_ASSIGNED: 'orders.order.unit-assigned',
    /** Tracking recorded or corrected — what a buyer notification would hang off. */
    SHIPMENT_RECORDED: 'orders.order.shipment-recorded',
} as const;

/** Order statuses in which a unit may be scanned and assigned. */
export const UNIT_ASSIGNABLE_STATUSES = ['PAID', 'PROCESSING'] as const;

/** A cart is a short list of intentions, not a warehouse — bounded so one read stays one query. */
export const CART_MAX_ITEMS = 50;

// ── Multi-item orders ───────────────────────────────────────────────────────

/** Most distinct lines one order may hold. */
export const ORDER_MAX_LINES = 10;
/** Most units of one line (each unit is its own serialized piece). */
export const ORDER_LINE_MAX_QUANTITY = 5;

/** Checkout-only error codes for baskets. */
export const BASKET_ERROR_CODES = {
    /** A basket mixes drops from different organizations; one charge goes to one gateway account. */
    MIXED_ORGANIZATIONS: 'ORDERS_MIXED_ORGANIZATIONS',
    /** The same checkout key was already used for a different basket. */
    CHECKOUT_KEY_REUSED: 'ORDERS_CHECKOUT_KEY_REUSED',
    /** More than one line or unit was sent but multi-item checkout is not switched on. */
    MULTI_ITEM_DISABLED: 'ORDERS_MULTI_ITEM_DISABLED',
} as const;

// ── Shipping configuration (docs/orders/shipping-rates.md) ──────────────────

export const SHIPPING_ERROR_CODES = {
    WAREHOUSE_NOT_FOUND: 'ORDERS_WAREHOUSE_NOT_FOUND',
    /** Warehouse codes are unique, archived ones included. */
    WAREHOUSE_CODE_TAKEN: 'ORDERS_WAREHOUSE_CODE_TAKEN',
    RATE_NOT_FOUND: 'ORDERS_SHIPPING_RATE_NOT_FOUND',
    /** A rate that priced an order line cannot be deleted for good: archive it instead. */
    RATE_IN_USE: 'ORDERS_SHIPPING_RATE_IN_USE',
    /** A warehouse that active rates are tied to cannot be archived: those rates would never apply. */
    WAREHOUSE_HAS_RATES: 'ORDERS_WAREHOUSE_HAS_RATES',
    /** A warehouse can only serve a market that includes the warehouse's own country. */
    WAREHOUSE_COUNTRY_MISMATCH: 'ORDERS_WAREHOUSE_COUNTRY_MISMATCH',
    /** A market, drop, warehouse or organization named in the body does not exist. */
    REFERENCE_NOT_FOUND: 'ORDERS_SHIPPING_REFERENCE_NOT_FOUND',
} as const;
