import { Prisma } from '@hitbox/database';
import type { OrderWriteRepository } from '../repository/order-write.repository';
import type { BasketLine } from './checkout-key';
import { itemDiscountOf, netUnitPrice, shippingWaivedOf } from './line-discount';

/**
 * Orders' side of the two ports other modules define over it.
 *
 * `OrderLedgerAdapter` answers payments' `IOrderLedger` (place, settle,
 * cancel, refund, sweep). `OrderRevenueAdapter` answers finance's
 * `IOrderRevenueSource` (what was this unit sold for, and what did it cost).
 * `OrderInvoicingAdapter` answers tax's `IInvoiceableOrderSource` (who bought
 * what, at what price, billed where).
 *
 * None of the three interfaces is imported here. All are structural: orders is the
 * *provider* in both relationships, and a provider that imports its consumers'
 * type definitions has the dependency arrow backwards. Bootstrap is where the
 * two shapes are checked against each other, by assignment.
 */

/** A basket line from another module, in orders' shape. */
function toBasketLine(l: {
    productId: string;
    variantId?: string | null;
    quantity: number;
    parts?: { productId: string; variantId?: string | null }[] | null;
}): BasketLine {
    return {
        productId: l.productId,
        variantId: l.variantId ?? null,
        quantity: l.quantity,
        ...(l.parts && l.parts.length > 0
            ? { parts: l.parts.map((p) => ({ productId: p.productId, variantId: p.variantId ?? null })) }
            : {}),
    };
}

/** Matches `IOrderLedger` in @hitbox/payments. */
export class OrderLedgerAdapter {
    constructor(private readonly orders: OrderWriteRepository) { }

    async placeOrder(input: {
        buyerId: string;
        lines: {
            productId: string;
            variantId?: string | null;
            quantity: number;
            parts?: { productId: string; variantId?: string | null }[] | null;
        }[];
        marketId?: string | null;
        holdSeconds: number;
        termsAccepted: boolean;
        shippingAddressId?: string | null;
        billingAddressId?: string | null;
        clientRequestKey?: string | null;
        couponCode?: string | null;
    }) {
        const placed = await this.orders.placeOrder({
            buyerId: input.buyerId,
            lines: input.lines.map(toBasketLine),
            marketId: input.marketId ?? null,
            holdSeconds: input.holdSeconds,
            termsAccepted: input.termsAccepted,
            shippingAddressId: input.shippingAddressId ?? null,
            billingAddressId: input.billingAddressId ?? null,
            clientRequestKey: input.clientRequestKey ?? null,
            couponCode: input.couponCode ?? null,
            now: new Date(),
        });

        const first = placed.lines[0]!;
        return {
            orderId: placed.orderId,
            // The first unit and hold, for callers that predate multi-item orders.
            skuId: first.skuIds[0]!,
            reservationId: first.reservationIds[0]!,
            organizationId: placed.organizationId,
            marketId: placed.marketId,
            unitPrice: first.unitPrice.toFixed(2),
            amount: placed.amount.toFixed(2),
            currency: placed.currency,
            costOfGoods: first.costOfGoods?.toFixed(2) ?? null,
            expiresAt: placed.expiresAt.toISOString(),
            lines: placed.lines.map((l) => ({
                lineId: l.lineId,
                position: l.position,
                productId: l.productId,
                variantId: l.variantId,
                quantity: l.quantity,
                unitPrice: l.unitPrice.toFixed(2),
                subtotal: l.subtotal.toFixed(2),
                taxAmount: l.taxAmount.toFixed(2),
                shippingAmount: l.shippingAmount.toFixed(2),
                lineTotal: l.lineTotal.toFixed(2),
                skuIds: l.skuIds,
                reservationIds: l.reservationIds,
                group: l.group ?? null,
            })),
        };
    }

    /** Price and availability, nothing held. Matches `IOrderLedger.quoteSale`. */
    async quoteSale(input: {
        productId: string;
        variantId?: string | null;
        marketId?: string | null;
        quantity?: number;
        parts?: { productId: string; variantId?: string | null }[] | null;
        buyerId?: string | null;
        shippingAddressId?: string | null;
        billingAddressId?: string | null;
    }) {
        const quote = await this.orders.quote({
            productId: input.productId,
            variantId: input.variantId ?? null,
            parts: input.parts?.map((p) => ({ productId: p.productId, variantId: p.variantId ?? null })) ?? null,
            marketId: input.marketId ?? null,
            ...(input.quantity ? { quantity: input.quantity } : {}),
            buyerId: input.buyerId ?? null,
            shippingAddressId: input.shippingAddressId ?? null,
            billingAddressId: input.billingAddressId ?? null,
            now: new Date(),
        });
        return {
            productId: quote.productId,
            variantId: quote.variantId,
            marketId: quote.marketId,
            currency: quote.currency,
            unitPrice: quote.unitPrice.toFixed(2),
            availability: quote.availability,
            unavailableReason: quote.unavailableReason,
            availableUnits: quote.availableUnits,
            /** What shipping costs for the asked-for quantity, tax included. */
            shippingAmount: quote.shippingAmount.toFixed(2),
            /** Box only: the price split per part, as checkout will freeze it. */
            parts: quote.parts?.map((p) => ({
                productId: p.productId,
                variantId: p.variantId,
                quantity: p.quantity,
                subtotal: p.subtotal.toFixed(2),
            })) ?? null,
        };
    }

    markPaid(input: { orderId: string; settledAt: Date }): Promise<boolean> {
        return this.orders.markPaid(input);
    }

    markFailed(input: { orderId: string; reason: string }): Promise<boolean> {
        return this.orders.markFailed(input);
    }

    markRefunded(input: {
        orderId: string;
        orderLineId?: string | null;
        refundedAt: Date;
        refundRequestId?: string;
        actorId?: string | null;
        unitReturned?: boolean;
        releaseSkuIds?: string[];
    }): Promise<boolean> {
        return this.orders.markRefunded(input);
    }

    /** Claims part of a line's (and its order's) refundable balance before money moves. */
    reserveRefund(input: { orderId: string; orderLineId: string | null; amount: string }) {
        return this.orders.reserveRefund({
            orderId: input.orderId,
            orderLineId: input.orderLineId,
            amount: new Prisma.Decimal(input.amount),
        });
    }

    /** Gives a reserved amount back (the money did not move, or the provider failed it). */
    releaseRefund(input: { orderId: string; orderLineId: string | null; amount: string }): Promise<void> {
        return this.orders.releaseRefund({
            orderId: input.orderId,
            orderLineId: input.orderLineId,
            amount: new Prisma.Decimal(input.amount),
        });
    }

    /** The units of a line, so a refund can say which ones come back. */
    async findLineUnits(input: { orderId: string; orderLineId: string | null }) {
        const found = await this.orders.findLineUnits(input);
        if (!found) return null;
        return {
            orderLineId: found.orderLineId,
            quantity: found.quantity,
            lineTotal: found.lineTotal.toFixed(2),
            refundedAmount: found.refundedAmount.toFixed(2),
            units: found.units,
        };
    }

    async findOrderSummary(orderId: string) {
        const order = await this.orders.findSummary(orderId);
        if (!order) return null;
        return {
            orderId: order.id,
            buyerId: order.buyerId,
            status: order.status,
            organizationId: order.organizationId,
            skuId: order.skuId,
            claimId: order.claimId,
            amount: order.amount.toFixed(2),
            refundedAmount: order.refundedAmount.toFixed(2),
            lineCount: order._count.lines,
            lines: order.lines.map((line) => ({
                id: line.id,
                position: line.position,
                quantity: line.quantity,
                lineTotal: line.lineTotal.toFixed(2),
                refundedAmount: line.refundedAmount.toFixed(2),
            })),
            currency: order.currency,
            gateway: order.gateway,
            // Starts the return window — payments enforces RETURN_WINDOW_DAYS from it.
            deliveredAt: order.deliveredAt,
        };
    }

    findLiveHold(orderId: string) {
        return this.orders.findLiveHold(orderId);
    }

    findOpenCheckout(input: {
        buyerId: string;
        lines: {
            productId: string;
            variantId: string | null;
            quantity: number;
            parts?: { productId: string; variantId?: string | null }[] | null;
        }[];
        marketId: string | null;
        clientRequestKey?: string | null;
        couponCode?: string | null;
    }) {
        return this.orders.findOpenCheckout({ ...input, lines: input.lines.map(toBasketLine) });
    }

    releaseExpiredReservations(now: Date): Promise<number> {
        return this.orders.releaseExpiredReservations(now);
    }
}

/** Matches `IOrderRevenueSource` in @hitbox/finance. */
export class OrderRevenueAdapter {
    constructor(private readonly orders: OrderWriteRepository) { }

    /**
     * What one sold unit earned: the line's unit price (tax included, shipping
     * not), at its own drop's cost, for the artist and collection of ITS drop.
     * An order from before unit rows existed falls back to the whole order.
     */
    async findAccruableOrderForSku(skuId: string) {
        const unit = await this.orders.findAccruableUnitForSku(skuId);
        if (unit) return this.toUnitSnapshot(unit);
        const order = await this.orders.findAccruableOrderForSku(skuId);
        return order ? this.toSnapshot(order) : null;
    }

    private toUnitSnapshot(unit: NonNullable<Awaited<ReturnType<OrderWriteRepository['findAccruableUnitForSku']>>>) {
        const line = unit.orderLine;
        const order = line.order;
        const prices = line.drop.dropPrices;
        const row =
            prices.find((p) => p.marketId === order.marketId && p.variantId === line.variantId) ??
            prices.find((p) => p.marketId === order.marketId) ??
            null;
        return {
            orderId: order.id,
            status: order.status,
            buyerId: order.buyerId,
            organizationId: order.organizationId,
            productId: line.productId,
            collectionId: line.drop.collectionId,
            artistId: line.drop.artistId,
            marketId: order.marketId,
            // What the buyer paid for this unit: the discount, if any, comes off the artist's royalty base.
            grossRevenue: netUnitPrice(line).toFixed(2),
            costOfGoods: row?.costOfGoods ? row.costOfGoods.toFixed(2) : null,
            currency: order.currency,
            quantity: 1,
        };
    }

    async findOrderRevenue(orderId: string) {
        const order = await this.orders.findOrderRevenue(orderId);
        return order ? this.toSnapshot(order) : null;
    }

    /**
     * Every unit a settled order sold, each priced as `findAccruableOrderForSku`
     * prices one unit, plus the unit row and the sale time. Royalty accrues
     * from this at the sale. Units already taken back on a refund are left out.
     * An order from before unit rows existed is one entry for the whole order.
     */
    async findAccruableUnitsForOrder(orderId: string) {
        const { hasUnits, units } = await this.orders.findAccruableUnitsForOrder(orderId);
        if (hasUnits) {
            return units.map((unit) => ({
                ...this.toUnitSnapshot(unit),
                orderLineUnitId: unit.id,
                skuId: unit.skuId,
                saleAt: unit.orderLine.order.paidAt ?? unit.orderLine.order.placedAt,
            }));
        }
        const [sale, revenue] = await Promise.all([
            this.orders.findLegacySale(orderId),
            this.orders.findOrderRevenue(orderId),
        ]);
        if (!sale || !revenue) return [];
        return [{
            ...this.toSnapshot(revenue),
            orderLineUnitId: null,
            skuId: sale.skuId,
            saleAt: sale.paidAt ?? sale.placedAt,
        }];
    }

    listSettledOrderIds(input: { from: Date | null; to: Date; afterId?: string | null; take: number }) {
        return this.orders.listSettledOrderIds(input);
    }

    /**
     * Picks the cost of goods that actually applies to this sale.
     *
     * A drop can carry several price rows — one per market, optionally per
     * variant — and only the row the order was priced from states the right
     * cost. Matching on both keeps a US order from being costed at the Indian
     * manufacturing figure. Null when nothing matches, which the accrual
     * treats as a zero cost and therefore a royalty on gross: worth knowing,
     * and the log says so.
     */
    private toSnapshot(order: {
        id: string;
        buyerId: string;
        status: string;
        organizationId: string | null;
        productId: string;
        variantId: string | null;
        marketId: string | null;
        quantity: number;
        amount: Prisma.Decimal;
        currency: string;
        /** The order's lines. Empty for an order that predates them: the single-item fields apply. */
        lines?: {
            productId: string;
            variantId: string | null;
            quantity: number;
            drop: { dropPrices: { marketId: string; variantId: string | null; costOfGoods: Prisma.Decimal | null }[] };
        }[];
        drop: {
            collectionId: string | null;
            artistId: string | null;
            dropPrices: {
                marketId: string;
                variantId: string | null;
                costOfGoods: Prisma.Decimal | null;
            }[];
        };
    }) {
        const priceRow =
            order.drop.dropPrices.find(
                (row) => row.marketId === order.marketId && row.variantId === order.variantId,
            ) ??
            order.drop.dropPrices.find((row) => row.marketId === order.marketId) ??
            null;

        const unitCost = priceRow?.costOfGoods ?? null;

        // A multi-line order costs the sum of its lines, each at its own drop's
        // cost for this market. Without lines the single-item figure below applies.
        const costFromLines = (order.lines ?? []).length > 1 ? sumLineCosts(order) : null;

        return {
            orderId: order.id,
            status: order.status,
            buyerId: order.buyerId,
            organizationId: order.organizationId,
            productId: order.productId,
            collectionId: order.drop.collectionId,
            artistId: order.drop.artistId,
            marketId: order.marketId,
            grossRevenue: order.amount.toFixed(2),
            // Cost is per unit in the catalog; the order's gross covers
            // `quantity` of them, so the two have to be brought to the same
            // basis or the margin is wrong by a factor of the quantity.
            costOfGoods: costFromLines
                ? costFromLines.toFixed(2)
                : unitCost ? unitCost.times(order.quantity).toFixed(2) : null,
            currency: order.currency,
            quantity: order.quantity,
        };
    }
}

/** Total cost of goods across lines, or null when any line has no cost recorded (then the cost is unknown). */
function sumLineCosts(
    order: {
        marketId: string | null;
        lines?: {
            variantId: string | null;
            quantity: number;
            drop: { dropPrices: { marketId: string; variantId: string | null; costOfGoods: Prisma.Decimal | null }[] };
        }[];
    },
): Prisma.Decimal | null {
    let total: Prisma.Decimal | null = null;
    for (const line of order.lines ?? []) {
        const row =
            line.drop.dropPrices.find((p) => p.marketId === order.marketId && p.variantId === line.variantId) ??
            line.drop.dropPrices.find((p) => p.marketId === order.marketId) ??
            null;
        if (!row?.costOfGoods) return null;
        const cost = row.costOfGoods.times(line.quantity);
        total = total ? total.plus(cost) : cost;
    }
    return total;
}

/**
 * The tax frozen onto an order line, if any. A snapshot counts only when a rate was
 * actually found at checkout (a tax type is recorded); otherwise the invoice resolves
 * the rate itself, and refuses if there is none.
 */
function taxSnapshotOf(line: {
    taxRate: Prisma.Decimal;
    hsnCode: string | null;
    snapshot: Prisma.JsonValue;
}) {
    const snapshot = line.snapshot as { tax?: { taxType?: string | null; configurationId?: string | null } | null } | null;
    const taxType = snapshot?.tax?.taxType;
    if (taxType !== 'GST' && taxType !== 'SALES_TAX' && taxType !== 'EXEMPT') return null;
    return {
        taxType: taxType as 'GST' | 'SALES_TAX' | 'EXEMPT',
        taxRate: line.taxRate.toFixed(3),
        hsnCode: line.hsnCode,
        configurationId: snapshot?.tax?.configurationId ?? null,
    };
}

/**
 * Matches `IInvoiceableOrderSource` in @hitbox/tax.
 *
 * Kept separate from `OrderRevenueAdapter` because the two answer different
 * questions from different callers: finance asks what the sale earned, tax asks
 * what the document should say. Only this one exposes the buyer's name and
 * billing address, so only the invoicing path ever loads them.
 */
export class OrderInvoicingAdapter {
    constructor(private readonly orders: OrderWriteRepository) { }

    async findById(orderId: string) {
        const order = await this.orders.findInvoiceableOrder(orderId);
        if (!order) return null;

        const billing = order.orderAddresss[0] ?? null;

        return {
            orderId: order.id,
            buyerId: order.buyerId,
            organizationId: order.organizationId,
            productId: order.productId,
            skuId: order.skuId,
            productName: order.drop.name,
            quantity: order.quantity,
            unitPrice: order.unitPrice.toFixed(2),
            amount: order.amount.toFixed(2),
            // Every line of the order. A legacy order with no line rows yields none,
            // and the invoice falls back to the single-item fields above.
            lines: order.lines.map((line) => {
                const itemDiscount = itemDiscountOf(line);
                const discounted = itemDiscount.gt(0);
                return {
                    productId: line.productId,
                    // An invoice line has room for one unit; several are described by the quantity.
                    skuId: line.units.length === 1 ? (line.units[0]?.skuId ?? null) : null,
                    // A discounted line is invoiced at what was paid. An unequal split of that over several
                    // units has no exact unit price, so it is one line for the quantity, named as such.
                    productName: discounted && line.quantity > 1
                        ? `${line.drop.name} x ${line.quantity} (discount applied)`
                        : discounted ? `${line.drop.name} (discount applied)` : line.drop.name,
                    quantity: discounted ? 1 : line.quantity,
                    unitPrice: discounted ? line.subtotal.minus(itemDiscount).toFixed(2) : line.unitPrice.toFixed(2),
                    // The tax frozen at checkout. Absent on orders placed without a snapshot.
                    tax: taxSnapshotOf(line),
                    // Shipping the buyer was not charged (free-shipping offers) is not invoiced.
                    shippingAmount: line.shippingAmount.minus(shippingWaivedOf(line)).toFixed(2),
                };
            }),
            currency: order.currency,
            status: order.status,
            placedAt: order.placedAt,
            // The address snapshot's recipient name wins over the account's:
            // it is what the customer typed for this purchase, and it is the
            // name that belongs on their invoice.
            customerName:
                billing?.recipientName ?? order.buyer.fullName ?? order.buyer.email,
            customerEmail: order.buyer.email,
            billingAddress: billing
                ? {
                    lines: [billing.line1, billing.line2].filter(
                        (line): line is string => Boolean(line),
                    ),
                    city: billing.city,
                    state: billing.state,
                    postalCode: billing.postalCode,
                    countryCode: billing.countryCode,
                }
                : null,
        };
    }
}
