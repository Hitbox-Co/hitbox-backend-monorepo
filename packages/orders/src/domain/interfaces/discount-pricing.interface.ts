import type { Prisma } from '@hitbox/database';

/**
 * What orders needs from the discounts module to price a basket and to keep a
 * coupon's life in step with the order's. Orders defines the port, bootstrap
 * connects it, so orders never imports discounts. All amounts are integer minor
 * units; the order stores decimals and converts at this boundary.
 */
export interface DiscountLineInput {
    /** The order line's id (already generated), used to hand the allocation back. */
    lineId: string;
    productId: string;
    collectionId: string | null;
    artistId: string | null;
    category: string | null;
    quantity: number;
    unitMinor: number;
    subtotalMinor: number;
    shippingMinor: number;
}

export interface DiscountLineResult {
    lineId: string;
    /** Off the line's subtotal. */
    amountMinor: number;
    /** Shipping waived on the line. */
    shippingMinor: number;
}

export interface DiscountQuote {
    totalMinor: number;
    shippingWaivedMinor: number;
    perLine: DiscountLineResult[];
    /** What was applied, frozen onto the order by `reserve`. Opaque to orders. */
    plan: unknown;
}

export interface IDiscountPricing {
    /**
     * Evaluates the basket against the coupon (if any) and the automatic discounts.
     * A coupon that is not valid throws an AppError with the coupon error code;
     * no state changes here.
     */
    quote(input: {
        buyerId: string;
        marketId: string;
        currency: string;
        couponCode: string | null;
        lines: DiscountLineInput[];
        now: Date;
    }): Promise<DiscountQuote>;

    /**
     * Inside placeOrder's transaction: locks the coupon, re-checks its limits
     * authoritatively, records the reservation and the order's discount snapshot.
     * Idempotent per (coupon, order). Throws an AppError when a limit was lost to
     * a concurrent buyer, which rolls the whole order back.
     */
    reserve(
        tx: Prisma.TransactionClient,
        input: {
            orderId: string;
            buyerId: string;
            currency: string;
            quote: DiscountQuote;
            expiresAt: Date;
            now: Date;
        },
    ): Promise<void>;

    /** Payment settled: RESERVED to REDEEMED. Idempotent. */
    redeem(tx: Prisma.TransactionClient, orderId: string, now: Date): Promise<void>;

    /** Order cancelled or expired: RESERVED to RELEASED. A redeemed coupon is never released. */
    release(tx: Prisma.TransactionClient, orderId: string, reason: string, now: Date): Promise<void>;
}
