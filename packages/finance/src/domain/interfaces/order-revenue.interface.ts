/**
 * The one synchronous question finance asks the orders module.
 *
 * Finance accrues royalties when a sale **settles** (the buyer's payment
 * succeeds), whether or not the item is ever claimed, but the money facts it needs — what the buyer actually paid, what the unit cost to make,
 * which market and currency the sale settled in — belong to the order, and the
 * order belongs to another module. Rather than reaching into the `Order` table
 * (which would make finance un-extractable the moment orders becomes a
 * service), finance declares the question and bootstrap injects the answer.
 *
 * Consumer defines the port, provider implements the adapter: the same shape
 * as `IAccountLookup` (auth ← users) and `IArtistCollectionStats`
 * (collections ← artist). See docs/hitbox-architecture.md §6.
 */

/** Everything an accrual needs to know about the sale behind a claim. */
export interface OrderRevenueSnapshot {
    orderId: string;
    /** PAID / PROCESSING / SHIPPED / DELIVERED — anything settled. */
    status: string;
    buyerId: string;
    organizationId: string | null;
    productId: string;
    /** For rule resolution; snapshotted from the product at accrual time. */
    collectionId: string | null;
    artistId: string | null;
    marketId: string | null;
    /** Decimal strings, never numbers. */
    grossRevenue: string;
    /** Null when the catalog carries no cost for this market. */
    costOfGoods: string | null;
    currency: string;
    quantity: number;
}

/** One sold unit of a settled order: what royalty accrues on at the sale. */
export interface SoldUnitRevenue extends OrderRevenueSnapshot {
    /** The OrderLineUnit row. Null for an order from before unit rows existed. */
    orderLineUnitId: string | null;
    skuId: string | null;
    /** When the sale settled (Order.paidAt). The return window runs from here. */
    saleAt: Date;
}

export interface IOrderRevenueSource {
    /**
     * The settled order that sold this serialized unit, or null if there is
     * none. Kept for drill-downs; accrual itself now runs per order.
     *
     * Null is an ordinary answer, not an error: a unit can be claimed without
     * an order behind it (a giveaway, a promotional send, a support
     * replacement), and those owe no royalty. The accrual path treats null as
     * "nothing to post" and says so in the log.
     */
    findAccruableOrderForSku(skuId: string): Promise<OrderRevenueSnapshot | null>;

    /** Same snapshot, by order id — used when reversing a posted accrual. */
    findOrderRevenue(orderId: string): Promise<OrderRevenueSnapshot | null>;

    /**
     * Every unit a settled order sold, priced per unit, with the sale time.
     * Units already taken back on a refund are left out. Empty when the order
     * is not settled. This is what royalty accrues on, at the sale.
     */
    findAccruableUnitsForOrder(orderId: string): Promise<SoldUnitRevenue[]>;

    /**
     * Settled orders paid in [from, to), by id, a page at a time. The quarterly
     * payout run walks these to accrue any sale whose event was missed.
     */
    listSettledOrderIds(input: {
        from: Date | null;
        to: Date;
        afterId?: string | null;
        take: number;
    }): Promise<string[]>;
}
