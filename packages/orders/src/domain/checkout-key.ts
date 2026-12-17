import { createHash } from 'node:crypto';

/** For a box: the variant the buyer picked for one of its parts. */
export interface BasketPartChoice {
    productId: string;
    variantId: string | null;
}

/** One line of a basket as the buyer asked for it. */
export interface BasketLine {
    productId: string;
    variantId: string | null;
    quantity: number;
    /** Box only: the variant picked for each part that has variants. docs/products/group-drops.md. */
    parts?: BasketPartChoice[] | undefined;
}

/**
 * The part choices in canonical form ("" when none), so the same box with the
 * same sizes always reads the same whatever order the app sent them in.
 */
export function partsKeyOf(parts: readonly BasketPartChoice[] | null | undefined): string {
    if (!parts || parts.length === 0) return '';
    return parts
        .map((p) => `${p.productId}=${p.variantId ?? ''}`)
        .sort()
        .join(',');
}

const lineKey = (l: BasketLine) => `${l.productId}:${l.variantId ?? ''}:${partsKeyOf(l.parts)}`;

/**
 * Merges lines that name the same drop and variant (summing quantities) and
 * sorts them, so the same basket always has the same shape whatever order the
 * app sent it in. Also the deterministic order lines are locked in.
 */
export function normaliseBasket(lines: readonly BasketLine[]): BasketLine[] {
    const merged = new Map<string, BasketLine>();
    for (const line of lines) {
        // A box in two different sizes is two lines; the same choice merges.
        const key = lineKey(line);
        const existing = merged.get(key);
        if (existing) existing.quantity += line.quantity;
        else merged.set(key, { ...line });
    }
    return [...merged.values()].sort((a, b) => lineKey(a).localeCompare(lineKey(b)));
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
        // Part choices only when there are any, so a basket with no box keeps the key it always had.
        .map((l) => {
            const parts = partsKeyOf(l.parts);
            return `${l.productId}:${l.variantId ?? ''}:${l.quantity}${parts ? `:${parts}` : ''}`;
        })
        .join('|');
    // A different coupon is a different price, so it must not land on an open order priced without it.
    const coupon = couponCode ? `#${couponCode.trim().toUpperCase()}` : '';
    return createHash('sha256').update(`${canonical}#${marketId ?? ''}${coupon}`).digest('hex');
}
