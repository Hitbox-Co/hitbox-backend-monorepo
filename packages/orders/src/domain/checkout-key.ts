import { createHash } from 'node:crypto';

/** One line of a basket as the buyer asked for it. */
export interface BasketLine {
    productId: string;
    variantId: string | null;
    quantity: number;
}

/**
 * Merges lines that name the same drop and variant (summing quantities) and
 * sorts them, so the same basket always has the same shape whatever order the
 * app sent it in. Also the deterministic order lines are locked in.
 */
export function normaliseBasket(lines: readonly BasketLine[]): BasketLine[] {
    const merged = new Map<string, BasketLine>();
    for (const line of lines) {
        const key = `${line.productId}:${line.variantId ?? ''}`;
        const existing = merged.get(key);
        if (existing) existing.quantity += line.quantity;
        else merged.set(key, { ...line });
    }
    return [...merged.values()].sort((a, b) =>
        `${a.productId}:${a.variantId ?? ''}`.localeCompare(`${b.productId}:${b.variantId ?? ''}`),
    );
}

/**
 * A fingerprint of "this buyer wants these items in this market". A retried
 * checkout (lost response, double tap) produces the same key and so lands on
 * the open order instead of holding a second set of units.
 */
export function basketKey(
    lines: readonly BasketLine[],
    marketId: string | null,
    couponCode: string | null = null,
): string {
    const canonical = normaliseBasket(lines)
        .map((l) => `${l.productId}:${l.variantId ?? ''}:${l.quantity}`)
        .join('|');
    // A different coupon is a different price, so it must not land on an open order priced without it.
    const coupon = couponCode ? `#${couponCode.trim().toUpperCase()}` : '';
    return createHash('sha256').update(`${canonical}#${marketId ?? ''}${coupon}`).digest('hex');
}
