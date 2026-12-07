import { Prisma } from '@hitbox/database';

/**
 * What a discount took off an order line, read from the snapshot frozen at checkout.
 * `line.discountAmount` is the item part PLUS any shipping waived; the snapshot keeps the
 * two apart because only the item part changes the price of the goods (tax, royalty, invoice).
 */
interface DiscountSnapshot {
    discount?: { itemAmount?: string; shippingWaived?: string } | null;
}

export function itemDiscountOf(line: { snapshot: Prisma.JsonValue | null }): Prisma.Decimal {
    const d = (line.snapshot as DiscountSnapshot | null)?.discount;
    return new Prisma.Decimal(d?.itemAmount ?? 0);
}

export function shippingWaivedOf(line: { snapshot: Prisma.JsonValue | null }): Prisma.Decimal {
    const d = (line.snapshot as DiscountSnapshot | null)?.discount;
    return new Prisma.Decimal(d?.shippingWaived ?? 0);
}

/** What the buyer paid for the goods of one unit: (subtotal - item discount) / quantity, to the cent. */
export function netUnitPrice(line: {
    unitPrice: Prisma.Decimal;
    subtotal: Prisma.Decimal;
    quantity: number;
    snapshot: Prisma.JsonValue | null;
}): Prisma.Decimal {
    const discount = itemDiscountOf(line);
    if (discount.lte(0)) return line.unitPrice;
    return line.subtotal.minus(discount).div(line.quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}
