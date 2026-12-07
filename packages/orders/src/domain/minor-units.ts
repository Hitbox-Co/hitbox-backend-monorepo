import { Prisma } from '@hitbox/database';

/**
 * Conversions at the boundary with the discounts module, which works in integer
 * minor units. Orders stores two-decimal Decimals (INR and USD are both
 * two-decimal), so the factor is always 100.
 */

export function toMinorUnits(amount: Prisma.Decimal): number {
    return amount.times(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();
}

export function fromMinorUnits(minor: number): Prisma.Decimal {
    return new Prisma.Decimal(minor).div(100);
}

/**
 * The tax contained in a tax-inclusive amount: net - net / (1 + rate). `ratePercent`
 * is like "18.000". Used to recompute an order line's tax on what the buyer actually
 * pays for the goods after a discount.
 */
export function taxInNet(net: Prisma.Decimal, ratePercent: string): Prisma.Decimal {
    const divisor = new Prisma.Decimal(1).plus(new Prisma.Decimal(ratePercent).div(100));
    return net.minus(net.div(divisor)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}
