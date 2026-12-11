import { lastCompletedQuarter, payoutQuarterOf } from '@hitbox/finance';

/**
 * The in-server trigger for the quarterly royalty payout
 * (docs/finance/royalty-lifecycle.md, "Quarter end").
 *
 * The server calls `tick()` on a timer (ROYALTY_PAYOUT_CHECK_INTERVAL_SECONDS).
 * A tick runs the payout for the quarter that just ended, but only:
 *   - during the first `windowDays` days of the new quarter, so a restart in
 *     mid-quarter does not rescan orders for nothing; and
 *   - once per quarter in this process, after it succeeded. A failed run is
 *     retried on the next tick.
 *
 * Several instances may run it at once, and a restart may run it again: both
 * are safe, because there is one live payout per payee, currency and quarter
 * (a unique index) and accrual is keyed per unit. A second run pays nothing.
 *
 * The catch-up only looks back over the last two quarters. The one-off
 * backfill of every older order is the manual job
 * (`pnpm jobs:royalty-quarterly-payout`), which checks every settled order.
 */
export interface QuarterlyPayoutRunner {
    (input: { quarter: string; catchUpFrom: Date }): Promise<{
        period: { label: string } | null;
        scheduled: unknown[];
        skipped: unknown[];
        catchUp: { ordersChecked: number; entriesAccrued: number };
    }>;
}

export interface QuarterlyPayoutTriggerLogger {
    info(obj: object, msg: string): void;
    error(obj: object, msg: string): void;
}

export const QUARTERLY_PAYOUT_RUN_WINDOW_DAYS = 7;

const DAY_MS = 86_400_000;

export function createQuarterlyPayoutTrigger(deps: {
    run: QuarterlyPayoutRunner;
    logger: QuarterlyPayoutTriggerLogger;
    now?: () => Date;
    windowDays?: number;
}) {
    const now = deps.now ?? (() => new Date());
    const windowDays = deps.windowDays ?? QUARTERLY_PAYOUT_RUN_WINDOW_DAYS;
    let lastDone: string | null = null;
    let running = false;

    return {
        /** Resolves to the quarter label it ran, or null when it had nothing to do. */
        async tick(): Promise<string | null> {
            if (running) return null;
            const at = now();
            const quarter = lastCompletedQuarter(at);
            if (lastDone === quarter.label) return null;
            if (at.getTime() - quarter.end.getTime() >= windowDays * DAY_MS) return null;

            running = true;
            try {
                // Catch-up from the start of the quarter before: covers a sale
                // whose event was missed late in the previous quarter too.
                const catchUpFrom = payoutQuarterOf(new Date(quarter.start.getTime() - 1)).start;
                const result = await deps.run({ quarter: quarter.label, catchUpFrom });
                lastDone = quarter.label;
                deps.logger.info(
                    {
                        period: quarter.label,
                        scheduled: result.scheduled.length,
                        skipped: result.skipped.length,
                        ordersChecked: result.catchUp.ordersChecked,
                        caughtUp: result.catchUp.entriesAccrued,
                    },
                    'quarterly royalty payout trigger ran',
                );
                return quarter.label;
            } catch (err) {
                deps.logger.error({ err, period: quarter.label }, 'quarterly royalty payout failed; will retry');
                return null;
            } finally {
                running = false;
            }
        },
    };
}
