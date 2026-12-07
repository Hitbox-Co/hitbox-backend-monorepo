/**
 * Money helpers. Everything here works in INTEGER minor units (paise, cents) so a
 * discount can never drift by a fraction of a currency unit.
 */

/** floor(base * bps / 10000): the buyer never gets a rounded-up discount. */
export function percentOf(baseMinor: number, bps: number): number {
    if (baseMinor <= 0 || bps <= 0) return 0;
    return Math.floor((baseMinor * bps) / 10_000);
}

/**
 * Splits `totalMinor` across `weights` in proportion, with the largest-remainder
 * method: shares are floored, then the leftover units go to the biggest fractional
 * parts (ties to the earlier index). The shares always add up to exactly `total`.
 * A share never exceeds its own weight when total <= sum(weights).
 */
export function allocate(totalMinor: number, weights: number[]): number[] {
    const sum = weights.reduce((a, b) => a + b, 0);
    if (totalMinor <= 0 || sum <= 0) return weights.map(() => 0);
    const exact = weights.map((w) => (totalMinor * w) / sum);
    const shares = exact.map((x) => Math.floor(x));
    let left = totalMinor - shares.reduce((a, b) => a + b, 0);
    const order = exact
        .map((x, i) => ({ i, frac: x - Math.floor(x) }))
        .filter(({ i }) => (weights[i] ?? 0) > 0)
        .sort((a, b) => b.frac - a.frac || a.i - b.i);
    for (let k = 0; left > 0 && order.length > 0; k = (k + 1) % order.length) {
        shares[order[k]!.i]! += 1;
        left -= 1;
    }
    return shares;
}

/** Decimal "12.50" to 1250 minor units (2-decimal currencies, as everywhere else in orders). */
export function toMinor(amount: string | number | { toString(): string }): number {
    return Math.round(Number(amount.toString()) * 100);
}

/** 1250 to "12.50". */
export function fromMinor(minor: number): string {
    const sign = minor < 0 ? '-' : '';
    const abs = Math.abs(minor);
    return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
