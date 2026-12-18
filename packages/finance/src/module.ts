import { Router } from 'express';
import type { Request, RequestHandler } from 'express';
import type { PrismaClient } from '@hitbox/database';
import { createModuleLogger } from '@hitbox/shared';
import type { IEventBus } from '@hitbox/shared';
import {
    FINANCE_MANAGE_CAPABILITY,
    FINANCE_MODULE,
    FINANCE_READ_CAPABILITY,
} from './constants/finance.constant';
import { FinanceController } from './controller/finance.controller';
import type { FinanceAccessResolver } from './controller/finance.controller';
import type { IFinanceAuditRecorder } from './domain/interfaces/audit-recorder.port';
import { NOOP_FINANCE_AUDIT } from './domain/interfaces/audit-recorder.port';
import type { IOpenReturns } from './domain/interfaces/open-returns.interface';
import type { IOrderRevenueSource } from './domain/interfaces/order-revenue.interface';
import { PayoutReportingAdapter } from './domain/payout-reporting.adapter';
import { FinanceLedgerRepository } from './repository/finance-ledger.repository';
import { PayoutRepository } from './repository/payout.repository';
import { RoyaltyLedgerRepository } from './repository/royalty-ledger.repository';
import { RoyaltyRuleRepository } from './repository/royalty-rule.repository';
import { FinanceLedgerService } from './service/finance-ledger.service';
import { RoyaltyAccrualService } from './service/royalty-accrual.service';
import { QuarterlyPayoutService } from './service/quarterly-payout.service';
import { RoyaltyPayoutService } from './service/royalty-payout.service';
import { RoyaltyRuleService } from './service/royalty-rule.service';

/** Structural guard — the shape of `requirePermission`, not an import. */
export interface FinancePermissionGuard {
    requirePermission(
        capability: string,
        options?: {
            /** May be async: resolving the owner can need a database read. */
            context?: (
                req: Request,
            ) =>
                | { organizationId?: string | null; ownerId?: string | null }
                | Promise<{ organizationId?: string | null; ownerId?: string | null }>;
            globalOnly?: boolean;
        },
    ): RequestHandler;
}

/**
 * The sale event this module accrues against. Matches the payload payments
 * publishes as `payments.payment.succeeded` (only the field read here).
 */
export interface SaleSettledEventPayload {
    orderId: string;
}

export interface FinanceModuleDeps {
    prisma: PrismaClient;
    eventBus: IEventBus;
    guard: FinancePermissionGuard;
    resolveAccess: FinanceAccessResolver;
    /** Orders answers "what was this unit sold for" — see the port. */
    orderRevenue: IOrderRevenueSource;
    /**
     * Payments answers "which sold units have a return in flight", so their
     * royalty waits until the return is settled. Optional: nothing is held
     * without it.
     */
    openReturns?: IOpenReturns;
    /** Defaults to a no-op so unit tests need no audit wiring. */
    audit?: IFinanceAuditRecorder;
    /**
     * The event name to accrue on. Defaults to payments'
     * `payments.payment.succeeded`; injectable so a test can drive the
     * subscriber without importing the payments package.
     */
    saleEventName?: string;
}

export interface FinanceModule {
    /** Consumed by payments: reverse royalties when money goes back. */
    royaltyReversal: Pick<RoyaltyAccrualService, 'reverseForOrder'>;
    /** Consumed by payments: book sales, refunds, chargebacks, corrections. */
    postings: Pick<
        FinanceLedgerService,
        | 'postSaleRevenue'
        | 'postRefund'
        | 'postChargeback'
        | 'postAdjustment'
        | 'postGatewayFee'
        | 'gatewayFeesPosted'
    >;
    /** Exposed for jobs and scripts that run the sweep without HTTP. */
    payouts: RoyaltyPayoutService;
    /** For the one-off cost-of-goods backfill job. */
    costOfGoods: Pick<FinanceLedgerService, 'bookCostOfGoods' | 'backfillCostOfGoods'>;
    /** The quarterly run (catch-up accrual, then schedule), for the scheduled job. */
    quarterly: QuarterlyPayoutService;
    accrual: RoyaltyAccrualService;
    /**
     * Tax's `IPayoutLookup`: was this payout actually PAID, and who approved
     * it. Form 16A and 1099-NEC report paid income, so tax asks here rather
     * than summing the royalty ledger — see docs/tax/compliance-mapping.md.
     */
    payoutReporting: PayoutReportingAdapter;
    createRouter(requireAuth: RequestHandler): Router;
}

/**
 * Wires the finance module.
 *
 * The one subscription is the important line in this file: royalties accrue on
 * `payments.payment.succeeded`, at the sale, whether or not the item is ever
 * claimed. Everything else here is plumbing.
 */
export function createFinanceModule(deps: FinanceModuleDeps): FinanceModule {
    const logger = createModuleLogger(FINANCE_MODULE);
    const audit = deps.audit ?? NOOP_FINANCE_AUDIT;

    const ruleRepo = new RoyaltyRuleRepository(deps.prisma);
    const ledgerRepo = new RoyaltyLedgerRepository(deps.prisma);
    const payoutRepo = new PayoutRepository(deps.prisma);
    const financeLedgerRepo = new FinanceLedgerRepository(deps.prisma);

    const rules = new RoyaltyRuleService({ rules: ruleRepo, logger });
    const accrual = new RoyaltyAccrualService({
        prisma: deps.prisma,
        rules: ruleRepo,
        ledger: ledgerRepo,
        financeLedger: financeLedgerRepo,
        orderRevenue: deps.orderRevenue,
        eventBus: deps.eventBus,
        audit,
        logger,
    });
    const payouts = new RoyaltyPayoutService({
        prisma: deps.prisma,
        payouts: payoutRepo,
        ledger: ledgerRepo,
        financeLedger: financeLedgerRepo,
        rules: ruleRepo,
        eventBus: deps.eventBus,
        audit,
        logger,
        ...(deps.openReturns ? { openReturns: deps.openReturns } : {}),
    });
    const quarterly = new QuarterlyPayoutService({
        accrual,
        payouts,
        orderRevenue: deps.orderRevenue,
        logger,
    });
    const ledger = new FinanceLedgerService({
        financeLedger: financeLedgerRepo,
        ledger: ledgerRepo,
        eventBus: deps.eventBus,
        audit,
        logger,
        orderRevenue: deps.orderRevenue,
    });

    // Accrue at the sale. The handler swallows its own errors on purpose: a
    // royalty that could not be posted must not fail a payment webhook. It is
    // logged, and the quarterly run's catch-up accrues it before any payout.
    deps.eventBus.subscribe<SaleSettledEventPayload>(
        deps.saleEventName ?? 'payments.payment.succeeded',
        async (payload) => {
            try {
                await accrual.accrueForOrder({ orderId: payload.orderId });
            } catch (error) {
                logger.error(
                    { err: error, orderId: payload.orderId },
                    'royalty accrual failed for sale — the quarterly catch-up will retry it',
                );
            }
            // The platform's own cost of the sale, next to its revenue. Same
            // rule: never fail the webhook; `pnpm jobs:backfill-cost-of-goods`
            // books anything missed.
            try {
                await ledger.bookCostOfGoods(payload.orderId);
            } catch (error) {
                logger.error(
                    { err: error, orderId: payload.orderId },
                    'cost of goods could not be booked for sale — run the backfill',
                );
            }
        },
    );

    const controller = new FinanceController({
        rules,
        accrual,
        payouts,
        ledger,
        resolveAccess: deps.resolveAccess,
    });

    return {
        royaltyReversal: accrual,
        postings: ledger,
        costOfGoods: ledger,
        payouts,
        quarterly,
        accrual,
        payoutReporting: new PayoutReportingAdapter(deps.prisma),

        createRouter(requireAuth) {
            const router = Router();
            router.use(requireAuth);
            const { requirePermission } = deps.guard;

            // Reads take the plain read capability; the SCOPE of that grant
            // (own / organization / global) is what narrows the rows, and it is
            // resolved from the grant inside the service. An artist calling
            // GET /royalty-entries gets their own accrual and nothing else.
            //
            // The owner context is **required**, not decorative. The engine
            // rejects an `own`-scoped grant outright when `context.ownerId` is
            // absent ("own-scoped grant requires an owner context"), because it
            // cannot tell whose record is being asked for. These routes never
            // name a record in the path — they return the caller's own slice —
            // so the owner *is* the caller, and saying so is what lets an
            // artist holding `payment-royalty:read:own` through at all.
            // Without it the whole FinanceScope.OWN branch below is
            // unreachable: every artist gets a 403 on their own earnings.
            const read = requirePermission(FINANCE_READ_CAPABILITY, {
                context: async (req) => ({ ownerId: (await deps.resolveAccess(req)).userId }),
            });
            // Writes are global-only in the catalog; `globalOnly` makes the
            // guard say so rather than relying on the service alone.
            const manage = requirePermission(FINANCE_MANAGE_CAPABILITY, { globalOnly: true });

            // Royalty rules
            router.get('/royalty-rules', read, controller.listRules);
            router.post('/royalty-rules', manage, controller.createRule);
            router.get('/royalty-rules/:ruleId', read, controller.getRule);
            // No PUT/PATCH and no DELETE: terms are versioned, not edited.
            router.post('/royalty-rules/:ruleId/close', manage, controller.closeRule);

            // Royalty ledger
            router.get('/royalty-entries', read, controller.listEntries);
            router.get('/royalty-entries/:entryId', read, controller.getEntry);
            router.post(
                '/royalty-entries/:entryId/reverse',
                // `manage` on the route, `override` re-checked in the
                // controller — two different powers, and the second one is
                // the one that cancels money someone is owed.
                manage,
                controller.reverseEntry,
            );
            router.post(
                '/royalty-entries/:entryId/reprice',
                // Same gate as reverse: `manage` here, `override` in the controller.
                manage,
                controller.repriceEntry,
            );

            // Balances & payouts
            router.get('/balances', read, controller.balances);
            router.get('/payouts', read, controller.listPayouts);
            router.post('/payouts/schedule', manage, controller.schedulePayouts);
            router.get('/payouts/:payoutId', read, controller.getPayout);
            router.post('/payouts/:payoutId/approve', manage, controller.approvePayout);
            router.post('/payouts/:payoutId/execute', manage, controller.executePayout);
            router.post('/payouts/:payoutId/fail', manage, controller.failPayout);

            // Corrections and the platform's own books
            router.get('/adjustments', read, controller.listAdjustments);
            router.post('/adjustments', manage, controller.createAdjustment);
            router.get('/ledger', read, controller.listLedger);
            router.get('/revenue-summary', read, controller.revenueSummary);

            return router;
        },
    };
}
