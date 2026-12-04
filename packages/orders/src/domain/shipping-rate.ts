import { Prisma } from '@hitbox/database';

/**
 * Shipping for one order line: pick the rate that applies, then price the line.
 *
 * Pure, so the rules are testable without a database. The repository loads the
 * market's active rates once and this chooses per line, which is why two lines of
 * one order can be charged differently (a poster rate and a figure rate).
 */

/** A rate row, as far as choosing between rates is concerned. */
export interface ShippingRateRow {
    id: string;
    marketId: string;
    /** Null = applies whichever warehouse the line ships from. */
    warehouseId: string | null;
    providerName: string;
    /** Set: this drop only. */
    productId: string | null;
    /** Set (with no productId): every drop of this category, any case. */
    category: string | null;
    amount: Prisma.Decimal;
    /** True: charged per unit of the line. False: once per line. */
    perUnit: boolean;
    priority: number;
}

export interface ShippingTarget {
    productId: string;
    /** The drop's category, if it has one. */
    category: string | null;
    /** The warehouse the line ships from, if one was chosen. */
    warehouseId: string | null;
}

/** How tightly a rate is aimed at this line. 0 = does not apply. */
function specificity(rate: ShippingRateRow, target: ShippingTarget): number {
    if (rate.productId) return rate.productId === target.productId ? 3 : 0;
    if (rate.category) {
        return target.category && rate.category.trim().toLowerCase() === target.category.trim().toLowerCase() ? 2 : 0;
    }
    return 1;
}

/**
 * The rate that applies to a line, or null (free shipping).
 *
 * Order of preference: the most specific target (drop, then category, then the
 * market's general rate); then a rate tied to this line's warehouse over one for
 * any warehouse; then the higher `priority`; then the lower id, so the answer is
 * the same every time. A rate tied to a *different* warehouse never applies.
 */
export function resolveShippingRate(
    rates: readonly ShippingRateRow[],
    target: ShippingTarget,
): ShippingRateRow | null {
    const applicable = rates
        .map((rate) => ({ rate, spec: specificity(rate, target) }))
        .filter(({ rate, spec }) => {
            if (spec === 0) return false;
            return rate.warehouseId === null || rate.warehouseId === target.warehouseId;
        });
    if (applicable.length === 0) return null;

    applicable.sort((a, b) => {
        if (b.spec !== a.spec) return b.spec - a.spec;
        const aw = a.rate.warehouseId === null ? 0 : 1;
        const bw = b.rate.warehouseId === null ? 0 : 1;
        if (bw !== aw) return bw - aw;
        if (b.rate.priority !== a.rate.priority) return b.rate.priority - a.rate.priority;
        return a.rate.id < b.rate.id ? -1 : a.rate.id > b.rate.id ? 1 : 0;
    });
    return applicable[0]!.rate;
}

/** What shipping the line costs: the amount once, or per unit. */
export function shippingForLine(rate: ShippingRateRow | null, quantity: number): Prisma.Decimal {
    if (!rate) return new Prisma.Decimal(0);
    return rate.perUnit ? rate.amount.times(quantity) : rate.amount;
}

/** The shipping facts frozen onto an order line, so a later rate edit cannot change it. */
export interface ShippingSnapshot {
    rateId: string;
    providerName: string;
    warehouseId: string | null;
    perUnit: boolean;
    /** The rate's amount (per unit or per line, see `perUnit`). */
    unitAmount: string;
}

export function shippingSnapshotOf(rate: ShippingRateRow, warehouseId: string | null): ShippingSnapshot {
    return {
        rateId: rate.id,
        providerName: rate.providerName,
        warehouseId,
        perUnit: rate.perUnit,
        unitAmount: rate.amount.toFixed(2),
    };
}
