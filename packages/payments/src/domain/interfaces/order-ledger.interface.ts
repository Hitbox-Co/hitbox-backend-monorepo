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
    /** For a box: the number of boxes. */
    quantity: number;
    /** Box only: the variant picked for each part. docs/products/group-drops.md. */
    parts?: { productId: string; variantId?: string | null }[] | null;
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
    /** A coupon code the buyer entered; the order module validates and applies it. */
    couponCode?: string | null;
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
    /** Set when the line is one part of a box. */
    group?: { dropId: string; key: string; quantity: number } | null;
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
    /** Units wanted (default 1): the answer says whether that many are free. For a box, boxes. */
    quantity?: number;
    /** Box only: the variant picked for each part. */
    parts?: { productId: string; variantId?: string | null }[] | null;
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
    /** Box only: the box price split per part for the quantity asked about. */
    parts?: { productId: string; variantId: string | null; quantity: number; subtotal: string }[] | null;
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
        /**
         * The line this refund was for. With it (or `releaseSkuIds`) only that line
         * is touched and the order becomes REFUNDED only once it is fully refunded;
         * with neither, the WHOLE order is refunded (a lost dispute).
         */
        orderLineId?: string | null;
        refundedAt: Date;
        /** Recorded on the order's status history. */
        refundRequestId?: string;
        actorId?: string | null;
        /** The shipped item came back (return confirmed) — release it to stock. */
        unitReturned?: boolean;
        /** The units coming back, to be released to stock when they never shipped or were returned. */
        releaseSkuIds?: string[];
    }): Promise<boolean>;

    /**
     * Claims `amount` of a line's, and its order's, refundable balance BEFORE the money
     * moves. Atomic: it succeeds only while neither the line nor the order would be
     * refunded past what was charged, so two refunds racing for the last of a balance
     * cannot both win. `orderLineId: null` means the order's only line.
     */
    reserveRefund(input: {
        orderId: string;
        orderLineId: string | null;
        amount: string;
    }): Promise<
        | {
            ok: true;
            orderLineId: string;
            lineRefunded: string;
            lineFullyRefunded: boolean;
            orderRefunded: string;
            orderFullyRefunded: boolean;
        }
        | { ok: false; reason: 'LINE_NOT_FOUND' | 'LINE_BALANCE' | 'ORDER_BALANCE' }
    >;

    /** Gives a reserved amount back: the money did not move, or the provider failed or cancelled the refund. */
    releaseRefund(input: { orderId: string; orderLineId: string | null; amount: string }): Promise<void>;

    /** The units of a line, oldest first: which are claimed, which were already let go. Null when there is no such line. */
    findLineUnits(input: { orderId: string; orderLineId: string | null }): Promise<{
        orderLineId: string;
        quantity: number;
        lineTotal: string;
        refundedAmount: string;
        units: { unitId: string; skuId: string; claimId: string | null; released: boolean }[];
    } | null>;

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
        /** Each line with its own refund balance, in order. Empty for an order with no line rows. */
        lines: {
            id: string;
            position: number;
            quantity: number;
            lineTotal: string;
            /** Processed refunds against this line. */
            refundedAmount: string;
        }[];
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
        couponCode?: string | null;
    }): Promise<string | null>;

    /** Releases every hold that has passed its expiry. Returns how many. */
    releaseExpiredReservations(now: Date): Promise<number>;
}
