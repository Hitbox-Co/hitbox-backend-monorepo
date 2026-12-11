/**
 * Royalty payout periods: calendar quarters in UTC.
 *
 * Payouts run once a quarter (Jan–Mar, Apr–Jun, Jul–Sep, Oct–Dec). These are
 * the same boundaries the tax module uses for the payout queue and Form 16A
 * quarters (`packages/tax/src/domain/fiscal-calendar.ts` `quarterOf`), so a
 * payout quarter and a TDS quarter are the same range. Re-declared here rather
 * than imported: finance must not depend on the tax module.
 *
 * The cutoff is the end of the quarter, exclusive: a sale is in the quarter's
 * payout when its return window closed **before** the first instant of the next
 * quarter (`eligibleAt < end`). A sale still inside its 30-day window at the
 * cutoff rolls into the next quarter's payout.
 */
export interface PayoutPeriod {
    /** Inclusive. */
    start: Date;
    /** Exclusive: the first instant of the next quarter, and the cutoff. */
    end: Date;
    /** `2026-Q4`. */
    label: string;
}

const LABEL = /^(\d{4})-Q([1-4])$/;

function period(year: number, index: number): PayoutPeriod {
    return {
        start: new Date(Date.UTC(year, index * 3, 1)),
        end: new Date(Date.UTC(year, index * 3 + 3, 1)),
        label: `${year}-Q${index + 1}`,
    };
}

/** The quarter containing `at`. */
export function payoutQuarterOf(at: Date): PayoutPeriod {
    return period(at.getUTCFullYear(), Math.floor(at.getUTCMonth() / 3));
}

/** The last quarter that has fully ended at `now` — what a quarterly run pays by default. */
export function lastCompletedQuarter(now: Date): PayoutPeriod {
    const current = payoutQuarterOf(now);
    return payoutQuarterOf(new Date(current.start.getTime() - 1));
}

/** Parses `2026-Q4`. Returns null for anything else. */
export function parsePayoutQuarter(label: string): PayoutPeriod | null {
    const match = LABEL.exec(label);
    if (!match) return null;
    return period(Number(match[1]), Number(match[2]) - 1);
}
