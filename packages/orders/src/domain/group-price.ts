/**
 * How a box's price is shared out across its parts. docs/products/group-drops.md.
 *
 * A box (group drop) has its own price, but it is sold as one order line per
 * part, because tax, royalties, refunds and fulfilment all work per part. Each
 * part line therefore needs its slice of the box price. The rule:
 *
 *   - Shares are proportional to each part's own price in the same market
 *     (unit price × units in the box). A part with no price there counts at the
 *     average unit price of the priced parts; with none priced, every unit
 *     counts the same.
 *   - Everything is in integer minor units, and the shares add up to the box
 *     price exactly (largest remainder).
 *   - A part with several units in the box gets a share divisible by its unit
 *     count when possible, so `unitPrice × quantity` is exact on its line.
 *     Whatever cannot be split that way goes to a part with one unit; if there
 *     is none, to the first part, whose `exact` is then false.
 */

export interface GroupPartWeight {
    /** Units of this part in one box. */
    quantity: number;
    /** The part's own unit price in this market, in minor units; null when it has none. */
    unitMinor: number | null;
}

export interface GroupShare {
    /** This part's slice of ONE box, in minor units. */
    shareMinor: number;
    /** True when `shareMinor` divides evenly by the part's quantity. */
    exact: boolean;
}

export function splitGroupPrice(totalMinor: number, parts: readonly GroupPartWeight[]): GroupShare[] {
    if (parts.length === 0) return [];
    if (!Number.isInteger(totalMinor) || totalMinor < 0) {
        throw new Error(`splitGroupPrice: total must be a non-negative integer, got ${totalMinor}`);
    }

    const priced = parts.filter((p) => p.unitMinor !== null && p.unitMinor > 0);
    const average = priced.length > 0
        ? priced.reduce((sum, p) => sum + (p.unitMinor as number), 0) / priced.length
        : 1;
    const weights = parts.map((p) =>
        (p.unitMinor !== null && p.unitMinor > 0 ? p.unitMinor : average) * p.quantity,
    );
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);

    const raw = weights.map((w) => (totalMinor * w) / totalWeight);
    const shares = raw.map((r, i) => Math.floor(r / parts[i]!.quantity) * parts[i]!.quantity);
    let rest = totalMinor - shares.reduce((sum, s) => sum + s, 0);

    // Hand out what is left one "unit step" at a time, biggest shortfall first.
    let progressed = true;
    while (rest > 0 && progressed) {
        progressed = false;
        const order = parts
            .map((_, i) => i)
            .sort((a, b) => (raw[b]! - shares[b]!) - (raw[a]! - shares[a]!) || a - b);
        for (const i of order) {
            const step = parts[i]!.quantity;
            if (step <= rest) {
                shares[i] = shares[i]! + step;
                rest -= step;
                progressed = true;
                if (rest === 0) break;
            }
        }
    }
    if (rest > 0) {
        // Only when every part has more than `rest` units: the leftover cannot be
        // split evenly anywhere, so the first part takes it.
        shares[0] = shares[0]! + rest;
    }
    return shares.map((shareMinor, i) => ({
        shareMinor,
        exact: shareMinor % parts[i]!.quantity === 0,
    }));
}
