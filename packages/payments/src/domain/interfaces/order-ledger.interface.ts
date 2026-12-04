/**
 * What payments needs the orders module to do.
 *
 * The dependency runs payments → orders and only that way, which is why
 * checkout lives here rather than in orders: the order is the *record* of a
 * purchase, but the purchase itself starts with money. Orders implements this
 * adapter; bootstrap connects them; neither module imports the other.
 *
 * Every method is idempotent or guarded, because each one is reachable from a
 * webhook the provider may deliver more than once.
 */

/** One line of the basket being bought. */
export interface BasketLineInput {
    productId: string;
    variantId?: string | null;
    quantity: number;
}

export interface PlaceOrderInput {
    buyerId: string;
    /** One or more lines. Everything is held or nothing is: see `placeOrder`. */
    lines: BasketLineInput[];
    marketId?: string | null;
    /** Seconds the serialized units are held while the buyer pays. */
    holdSeconds: number;
    termsAccepted: boolean;
    shippingAddressId?: string | null;
    billingAddressId?: string | null;
    /** Optional client Idempotency-Key, unique per buyer: a replay returns the same order. */
    clientRequestKey?: string | null;
}

export interface PlacedOrderLine {
    lineId: string;
    position: number;
    productId: string;
    variantId: string | null;
    quantity: number;
    unitPrice: string;
    subtotal: string;
    /** The tax inside `subtotal`, frozen at checkout. */
    taxAmount: string;
    shippingAmount: string;
    /** subtotal + shippingAmount. */
    lineTotal: string;
    /** One held unit per quantity. */
    skuIds: string[];
    reservationIds: string[];
}

export interface PlacedOrder {
    orderId: string;
    /** The first unit held, for callers that predate multi-item orders. */
    skuId: string;
    reservationId: string;
    organizationId: string | null;
    marketId: string | null;
    /** The first line's unit price, for callers that predate multi-item orders. */
    unitPrice: string;
    /** The grand total the card is charged: the sum of the lines. */
    amount: string;
    currency: string;
    costOfGoods: string | null;
    expiresAt: string;
    lines: PlacedOrderLine[];
}

export interface QuoteSaleInput {
    productId: string;
    variantId?: string | null;
    marketId?: string | null;
    /** Units wanted (default 1): the answer says whether that many are free. */
    quantity?: number;
    /**
     * Only used when `marketId` is absent: the server's backup for picking the
     * market (buyer's preferred market, then their address country, then the
     * default). The app should still send `marketId` itself.
     */
    buyerId?: string | null;
    shippingAddressId?: string | null;
    billingAddressId?: string | null;
}

export interface QuotedSale {
    productId: string;
    variantId: string | null;
    /** The market the price row belongs to (resolved when none was sent). */
    marketId: string | null;
    currency: string;
    /** Sticker price of one unit, tax included. */
    unitPrice: string;
    availability: 'IN_STOCK' | 'SOLD_OUT' | 'NOT_ON_SALE';
    unavailableReason: 'NOT_PUBLISHED' | 'NOT_OPEN_YET' | 'CLOSED' | 'SOLD_OUT' | null;
    /** Free units right now, counted only up to the quantity asked about. */
    availableUnits: number;
    /** Shipping for the quantity asked about, tax included. `"0.00"` when no rate applies. */
    shippingAmount?: string;
}

export interface IOrderLedger {
    /**
     * Price and availability right now, with no side effects: nothing is held
     * and no order exists. Same rules as `placeOrder`, but "sold out" and "not
     * on sale" are answers, not errors. Throws only for an unknown drop
     * (`ORDERS_NOT_FOUND`) or a drop with no price (`ORDERS_NO_PRICE`).
     */
    quoteSale(input: QuoteSaleInput): Promise<QuotedSale>;

    /**
     * Creates the order and holds a unit for it, in one transaction.
     *
     * Throws rather than returning null on "sold out" or "no price for your
     * market": those are things the buyer needs told, with a reason, not an
     * empty result the caller has to guess at.
     */
    placeOrder(input: PlaceOrderInput): Promise<PlacedOrder>;

    /**
     * Settlement: order → PAID, reservation → COMMITTED, `skuId` assigned.
     * Returns false if the order was already settled (a redelivered webhook)
     * or if the hold had expired and the unit is gone.
     */
    markPaid(input: { orderId: string; settledAt: Date }): Promise<boolean>;

    /** Payment failed or was abandoned: order → CANCELLED, hold released. */
    markFailed(input: { orderId: string; reason: string }): Promise<boolean>;

    /**
     * Refund completed: order → REFUNDED.
     *
     * The order's unit goes back into stock when it is physically back with
     * HitBox: it never shipped, or `unitReturned` says the return was
     * received. Otherwise (a lost dispute, a refund with no return) the item
     * is still with the buyer and stays on the order.
     */
    markRefunded(input: {
        orderId: string;
        refundedAt: Date;
        /** Recorded on the order's status history. */
        refundRequestId?: string;
        actorId?: string | null;
        /** The shipped item came back (return confirmed) — release it to stock. */
        unitReturned?: boolean;
    }): Promise<boolean>;

    /** The money facts a refund or a chargeback needs. */
    findOrderSummary(orderId: string): Promise<{
        orderId: string;
        buyerId: string;
        status: string;
        organizationId: string | null;
        skuId: string | null;
        claimId: string | null;
        /** The order's grand total. */
        amount: string;
        /** PROCESSED refunds so far, across all lines. */
        refundedAmount: string;
        /** How many lines the order has. */
        lineCount: number;
        currency: string;
        gateway: string;
        /** When the item was delivered — starts the return window. Null until then. */
        deliveredAt: Date | null;
    } | null>;

    /**
     * The units an unpaid order is still holding, if the holds have not expired
     * — what resuming a checkout needs. Null once they have lapsed.
     * `reservationId`/`skuId` are the first unit; `units` lists every one.
     */
    findLiveHold(orderId: string): Promise<{
        reservationId: string;
        skuId: string;
        expiresAt: Date;
        units: { reservationId: string; skuId: string; orderLineId: string | null }[];
    } | null>;

    /**
     * The buyer's unpaid order for this exact basket (same lines, same market)
     * whose holds are still live, if any — so a retried checkout lands on the
     * same order instead of holding a second set of units. A client
     * `Idempotency-Key` is checked first and returns that order whatever its
     * state; reusing a key for a different basket throws
     * `ORDERS_CHECKOUT_KEY_REUSED`. Null when there is none.
     */
    findOpenCheckout(input: {
        buyerId: string;
        lines: { productId: string; variantId: string | null; quantity: number }[];
        marketId: string | null;
        clientRequestKey?: string | null;
    }): Promise<string | null>;

    /** Releases every hold that has passed its expiry. Returns how many. */
    releaseExpiredReservations(now: Date): Promise<number>;
}
