import type { Logger } from 'pino';
import { ROYALTY_CATCH_UP_PAGE_SIZE } from '../constants/finance.constant';
import type { FinanceAccess } from '../domain/finance-access';
import { FinanceScope } from '../domain/finance-access';
import type { IOrderRevenueSource } from '../domain/interfaces/order-revenue.interface';
import { lastCompletedQuarter, parsePayoutQuarter } from '../domain/payout-period';
import type { SchedulePayoutsDto } from '../dto/finance.dto';
import type { RoyaltyAccrualService } from './royalty-accrual.service';
import type { RoyaltyPayoutService } from './royalty-payout.service';

export interface QuarterlyPayoutServiceDeps {
    accrual: Pick<RoyaltyAccrualService, 'accrueForOrder'>;
    payouts: Pick<RoyaltyPayoutService, 'schedule'>;
    orderRevenue: Pick<IOrderRevenueSource, 'listSettledOrderIds'>;
    logger: Logger;
}

/** The job's own grant: platform-wide, may schedule. It never approves or pays. */
const SYSTEM_ACCESS: FinanceAccess = {
    userId: 'system',
    scope: FinanceScope.GLOBAL,
    organizationIds: null,
    canManage: true,
    canOverride: false,
};

/**
 * The quarterly payout run, as one call for the scheduled job
 * (`pnpm jobs:royalty-quarterly-payout`, on day 1 of each quarter).
 *
 *   1. **Catch-up accrual.** Every settled sale paid before the cutoff gets its
 *      royalty, if it does not have one yet. This covers a payment event that
 *      was missed, and the first run also back-fills orders paid before
 *      accrual moved from the claim to the sale (paid, never claimed). Accrual
 *      is idempotent per unit, so re-reading an order costs a query, not money.
 *   2. **Schedule** the quarter's batches (`RoyaltyPayoutService.schedule`).
 *
 * Approving and paying stay with people (`/payouts/:id/approve`, `/execute`).
 */
export class QuarterlyPayoutService {
    constructor(private readonly deps: QuarterlyPayoutServiceDeps) { }

    async run(input: {
        quarter?: string;
        dryRun?: boolean;
        now?: Date;
        /** Only catch up sales paid on or after this. Omit to check every settled order. */
        catchUpFrom?: Date | null;
    } = {}) {
        const now = input.now ?? new Date();
        const period = input.quarter ? parsePayoutQuarter(input.quarter) : lastCompletedQuarter(now);
        // An invalid label is reported by `schedule` with its proper error; the
        // catch-up then simply runs up to now.
        const cutoff = period && period.end.getTime() <= now.getTime() ? period.end : now;

        let caughtUp = 0;
        let ordersChecked = 0;
        if (!input.dryRun) {
            let afterId: string | null = null;
            for (;;) {
                const ids: string[] = await this.deps.orderRevenue.listSettledOrderIds({
                    from: input.catchUpFrom ?? null,
                    to: cutoff,
                    afterId,
                    take: ROYALTY_CATCH_UP_PAGE_SIZE,
                });
                if (ids.length === 0) break;
                for (const orderId of ids) {
                    ordersChecked += 1;
                    try {
                        const result = await this.deps.accrual.accrueForOrder({ orderId, now });
                        caughtUp += result.entries.length;
                    } catch (error) {
                        // One bad order must not stop the quarter's payouts.
                        this.deps.logger.error(
                            { err: error, orderId },
                            'catch-up royalty accrual failed for order — replay required',
                        );
                    }
                }
                afterId = ids[ids.length - 1]!;
                if (ids.length < ROYALTY_CATCH_UP_PAGE_SIZE) break;
            }
        }

        const dto: SchedulePayoutsDto = {
            dryRun: input.dryRun ?? false,
            ...(input.quarter ? { quarter: input.quarter } : {}),
        };
        const result = await this.deps.payouts.schedule(dto, SYSTEM_ACCESS, null);
        this.deps.logger.info(
            { period: result.period.label, ordersChecked, caughtUp, scheduled: result.scheduled.length },
            'quarterly royalty payout run finished',
        );
        return { ...result, catchUp: { ordersChecked, entriesAccrued: caughtUp } };
    }
}
