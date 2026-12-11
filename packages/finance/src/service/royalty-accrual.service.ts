import { randomUUID } from 'node:crypto';
import { Prisma } from '@hitbox/database';
import type { PrismaClient } from '@hitbox/database';
import { AppError } from '@hitbox/shared';
import type { IEventBus } from '@hitbox/shared';
import type { Logger } from 'pino';
import {
    FINANCE_AUDIT_EVENTS,
    FINANCE_ERROR_CODES,
    FINANCE_EVENTS,
    ROYALTY_RETURN_WINDOW_DAYS,
} from '../constants/finance.constant';
import type { IFinanceAuditRecorder } from '../domain/interfaces/audit-recorder.port';
import type { IOrderRevenueSource } from '../domain/interfaces/order-revenue.interface';
import {
    accrualKeyFor,
    calculateRoyalty,
    resolveRule,
    reversalKeyFor,
    splitsOf,
} from '../domain/royalty-calculation';
import type { FinanceLedgerRepository } from '../repository/finance-ledger.repository';
import type {
    RoyaltyEntryRow,
    RoyaltyLedgerRepository,
} from '../repository/royalty-ledger.repository';
import type { RoyaltyRuleRepository } from '../repository/royalty-rule.repository';

export interface RoyaltyAccrualServiceDeps {
    prisma: PrismaClient;
    rules: RoyaltyRuleRepository;
    ledger: RoyaltyLedgerRepository;
    financeLedger: FinanceLedgerRepository;
    orderRevenue: IOrderRevenueSource;
    eventBus: IEventBus;
    audit: IFinanceAuditRecorder;
    logger: Logger;
}

/** What one accrual run produced, for the log and for the caller. */
export interface AccrualResult {
    accrued: boolean;
    reason?: 'NO_ORDER' | 'NO_RULE' | 'ALREADY_ACCRUED' | 'ZERO_AMOUNT';
    entries: { id: string; amount: string; currency: string; payeeId: string }[];
}

export interface ReversalInput {
    orderId: string;
    reason: string;
    reasonCode:
    | 'REFUND_REVERSAL'
    | 'DISPUTE_LOSS'
    | 'CALCULATION_ERROR'
    | 'RULE_CORRECTION'
    | 'MANUAL_CORRECTION';
    actorId: string | null;
    refundRequestId?: string | null;
    disputeCaseId?: string | null;
    correlationId?: string;
    /**
     * Reverse only the royalty accrued against these units. Omit both to reverse
     * the whole order, which is what a full refund or a lost dispute does.
     * `orderLineUnitIds` is preferred: packing can swap the serialized unit on a
     * line after the royalty accrued at the sale. `skuIds` matches entries that
     * carry no unit id (accrued before unit ids were recorded).
     */
    skuIds?: string[];
    orderLineUnitIds?: string[];
}

export interface ReversalResult {
    reversedEntryIds: string[];
    /**
     * Negative entries posted for royalty already paid out (or already in a
     * payout batch): deducted from the payee's next quarterly payout. Internal
     * accounting only — never shown to the artist.
     */
    clawbackEntryIds: string[];
    adjustmentIds: string[];
}

const DAY_MS = 86_400_000;

/**
 * Accrual and reversal — the two moments the royalty ledger is written.
 *
 * **Accrual happens at the sale.** The artist earns their share when the
 * buyer's payment settles, whether or not the item is ever claimed (product
 * decision; see docs/finance/artist-payouts-and-claim-visibility.md). The
 * trigger is `payments.payment.succeeded`, and the quarterly payout run
 * re-accrues any settled sale whose event was missed. Each entry carries
 * `eligibleAt` = sale + ROYALTY_RETURN_WINDOW_DAYS: it is not paid out until
 * the return window has closed, so returns are settled first.
 *
 * **Nothing here is ever edited.** A return before payout marks the original
 * REVERSED and writes an AdjustmentEntry that points back at it; a return after
 * the money was paid (or put in a batch) instead posts a *negative* entry that
 * is deducted from the payee's next quarterly payout. Both paths leave the
 * original row exactly as it was posted.
 */
export class RoyaltyAccrualService {
    constructor(private readonly deps: RoyaltyAccrualServiceDeps) { }

    /**
     * Subscriber for `payments.payment.succeeded`, and the quarterly run's
     * catch-up for every settled order.
     *
     * One entry per sold unit per payee. Safe to run any number of times: a
     * unit that already has an original entry — including one accrued at the
     * claim, before accrual moved to the sale, and one already reversed by a
     * return — is skipped, and the unique `accrualKey` catches a concurrent
     * duplicate. Every "nothing to do" branch returns rather than throws.
     */
    async accrueForOrder(input: { orderId: string; now?: Date }): Promise<AccrualResult> {
        const correlationId = randomUUID();
        const units = await this.deps.orderRevenue.findAccruableUnitsForOrder(input.orderId);
        if (units.length === 0) {
            return { accrued: false, reason: 'NO_ORDER', entries: [] };
        }

        const existing = (await this.deps.ledger.findByOrder(input.orderId)).filter(
            (entry) => entry.entryType === 'ORIGINAL',
        );
        const created: AccrualResult['entries'] = [];
        let sawRule = false;

        for (const unit of units) {
            const already = existing.some((entry) =>
                unit.orderLineUnitId !== null && entry.orderLineUnitId !== null
                    ? entry.orderLineUnitId === unit.orderLineUnitId
                    : entry.skuId !== null && entry.skuId === unit.skuId,
            );
            if (already) {
                sawRule = true;
                continue;
            }

            const saleAt = new Date(unit.saleAt);
            const candidates = await this.deps.rules.findCandidates({
                productId: unit.productId,
                collectionId: unit.collectionId,
                artistId: unit.artistId,
                organizationId: unit.organizationId,
            });
            const rule = resolveRule(candidates, saleAt);
            if (!rule) {
                // Loud, because it is a configuration hole rather than a normal
                // outcome: somebody sold a product nobody is being paid for.
                this.deps.logger.warn(
                    { productId: unit.productId, orderId: unit.orderId },
                    'no royalty rule in force for this product — no royalty accrued',
                );
                continue;
            }
            sawRule = true;

            const unitKey = unit.orderLineUnitId ?? `order:${unit.orderId}:sku:${unit.skuId ?? 'none'}`;
            const splits = splitsOf(rule, unit.artistId);
            const grossRevenue = new Prisma.Decimal(unit.grossRevenue);
            const costOfGoods = unit.costOfGoods ? new Prisma.Decimal(unit.costOfGoods) : null;
            const eligibleAt = new Date(saleAt.getTime() + ROYALTY_RETURN_WINDOW_DAYS * DAY_MS);

            for (const split of splits) {
                const payeeId = split.artistId ?? split.organizationId;
                if (!payeeId) continue;

                const calculation = calculateRoyalty({
                    grossRevenue,
                    costOfGoods,
                    basis: rule.basis,
                    percentage: split.percentage,
                });

                // A zero accrual is not worth a row: it adds nothing to any
                // balance and makes every statement longer.
                if (calculation.amount.isZero()) continue;

                const entryId = randomUUID();
                const entry = await this.deps.ledger.createEntry({
                    id: entryId,
                    orderId: unit.orderId,
                    ruleId: rule.id,
                    skuId: unit.skuId,
                    claimId: null,
                    orderLineUnitId: unit.orderLineUnitId,
                    accrualKey: accrualKeyFor(unitKey, rule.id, payeeId),
                    payeeType: split.payeeType,
                    payeeArtistId: split.artistId,
                    payeeOrganizationId: split.organizationId,
                    basis: rule.basis,
                    percentage: split.percentage,
                    grossRevenue: calculation.grossRevenue,
                    costOfGoods: calculation.costOfGoods,
                    netProfit: calculation.netProfit,
                    amount: calculation.amount,
                    currency: unit.currency as never,
                    entryType: 'ORIGINAL',
                    status: 'ACCRUED',
                    accruedAt: saleAt,
                    saleAt,
                    eligibleAt,
                    createdAt: input.now ?? new Date(),
                });

                if (!entry) {
                    // The unique accrualKey rejected it: a concurrent run got
                    // there first. Not a problem.
                    continue;
                }

                // The platform's own books: a royalty owed is an expense against
                // the margin on that order. Keyed so a retry cannot post it twice.
                await this.deps.financeLedger.post({
                    id: randomUUID(),
                    orderId: unit.orderId,
                    entryType: 'ORIGINAL',
                    direction: 'DEBIT',
                    category: 'ROYALTY_EXPENSE',
                    amount: calculation.amount,
                    currency: unit.currency as never,
                    postingKey: `royalty-expense:${entry.id}`,
                    description: `Royalty accrued to ${split.payeeType.toLowerCase()} ${payeeId}`,
                    createdAt: new Date(),
                });

                created.push({
                    id: entry.id,
                    // toFixed(2), never toString(): a money string in this system
                    // always carries both decimal places.
                    amount: calculation.amount.toFixed(2),
                    currency: unit.currency,
                    payeeId,
                });

                await this.deps.audit.record({
                    eventType: FINANCE_AUDIT_EVENTS.ROYALTY_ACCRUE,
                    actor: { type: 'SYSTEM', id: null },
                    result: 'SUCCESS',
                    organizationId: unit.organizationId,
                    resource: { type: 'RoyaltyLedgerEntry', id: entry.id },
                    afterState: {
                        orderId: unit.orderId,
                        orderLineUnitId: unit.orderLineUnitId,
                        ruleId: rule.id,
                        payeeId,
                        basis: rule.basis,
                        percentage: split.percentage.toString(),
                        grossRevenue: calculation.grossRevenue.toString(),
                        costOfGoods: calculation.costOfGoods.toString(),
                        netProfit: calculation.netProfit.toString(),
                        amount: calculation.amount.toString(),
                        currency: unit.currency,
                        saleAt: saleAt.toISOString(),
                        eligibleAt: eligibleAt.toISOString(),
                    },
                    correlationId,
                });
            }
        }

        if (created.length === 0) {
            return { accrued: false, reason: sawRule ? 'ALREADY_ACCRUED' : 'NO_RULE', entries: [] };
        }

        await this.deps.eventBus.publish(FINANCE_EVENTS.ROYALTY_ACCRUED, {
            orderId: input.orderId,
            entries: created,
        });
        this.deps.logger.info(
            { orderId: input.orderId, count: created.length },
            'royalty accrued at sale',
        );
        return { accrued: true, entries: created };
    }

    /**
     * Reverses every royalty accrued against one order.
     *
     * Called by the payments module when a refund is executed or a dispute is
     * lost — through a port, so payments never touches this table. Two paths,
     * chosen per entry by what has already happened to the money:
     *
     *   **Not yet in a payout** (ACCRUED) — the entry is marked REVERSED and
     *   drops out of the payee's balance. This is the normal case: a sale is
     *   not payable until its 30-day return window has closed, so a return
     *   inside the window is settled before any payout is worked out.
     *
     *   **Already paid, or already in a scheduled batch** (PAID /
     *   PENDING_PAYOUT) — a late return. Nothing is taken back from the artist
     *   directly. A *negative* ADJUSTMENT entry is posted instead, payable at
     *   once, so it is deducted from their next quarterly payout; the batch it
     *   may already sit in is left intact. Internal accounting only: the artist's
     *   views never show it.
     *
     * The difference matters: the first is a correction, the second is a
     * deduction carried to the next payout. Collapsing them would either
     * overstate what an artist has been paid or rewrite a settled statement.
     */
    async reverseForOrder(input: ReversalInput): Promise<ReversalResult> {
        const correlationId = input.correlationId ?? randomUUID();
        const entries = await this.deps.ledger.findByOrder(input.orderId);
        const units = input.orderLineUnitIds ? new Set(input.orderLineUnitIds) : null;
        const skus = input.skuIds ? new Set(input.skuIds) : null;
        const selected = (entry: RoyaltyEntryRow): boolean => {
            if (!units && !skus) return true;
            if (units && entry.orderLineUnitId !== null) return units.has(entry.orderLineUnitId);
            return skus !== null && entry.skuId !== null && skus.has(entry.skuId);
        };
        const originals = entries.filter(
            (entry) =>
                entry.entryType === 'ORIGINAL' &&
                entry.status !== 'REVERSED' &&
                selected(entry),
        );

        const result: ReversalResult = {
            reversedEntryIds: [],
            clawbackEntryIds: [],
            adjustmentIds: [],
        };
        if (originals.length === 0) return result;

        for (const entry of originals) {
            await this.reverseSingle(entry, input, correlationId, result);
        }

        if (result.reversedEntryIds.length > 0 || result.clawbackEntryIds.length > 0) {
            await this.deps.eventBus.publish(FINANCE_EVENTS.ROYALTY_REVERSED, {
                orderId: input.orderId,
                reversedEntryIds: result.reversedEntryIds,
                clawbackEntryIds: result.clawbackEntryIds,
                reasonCode: input.reasonCode,
            });
        }

        this.deps.logger.info(
            {
                orderId: input.orderId,
                reversed: result.reversedEntryIds.length,
                clawedBack: result.clawbackEntryIds.length,
                reasonCode: input.reasonCode,
            },
            'royalty entries reversed',
        );
        return result;
    }

    /**
     * One entry's reversal, atomically: the status change (or the clawback
     * posting), the adjustment row, the matching platform-ledger credit and
     * the audit record all commit together. A correction whose audit row
     * failed is a correction nobody can account for, which is precisely the
     * thing the immutability principle exists to prevent.
     */
    private async reverseSingle(
        entry: RoyaltyEntryRow,
        input: ReversalInput,
        correlationId: string,
        result: ReversalResult,
    ): Promise<void> {
        const now = new Date();
        // Paid, or already committed to a batch: deduct from the next payout.
        const late = entry.status === 'PAID' || entry.status === 'PENDING_PAYOUT';
        await this.deps.prisma.$transaction(async (tx) => {
                let resultingEntryId: string | null = null;

                if (late) {
                    const clawbackId = randomUUID();
                    const posted = await this.deps.ledger.createEntry(
                        {
                            id: clawbackId,
                            orderId: entry.orderId,
                            ruleId: entry.ruleId,
                            skuId: entry.skuId,
                            claimId: entry.claimId,
                            orderLineUnitId: entry.orderLineUnitId,
                            accrualKey: reversalKeyFor(entry.id),
                            payeeType: entry.payeeType,
                            payeeArtistId: entry.payeeArtistId,
                            payeeOrganizationId: entry.payeeOrganizationId,
                            basis: entry.basis,
                            percentage: entry.percentage,
                            grossRevenue: entry.grossRevenue,
                            costOfGoods: entry.costOfGoods,
                            netProfit: entry.netProfit,
                            amount: entry.amount.negated(),
                            currency: entry.currency,
                            entryType: 'ADJUSTMENT',
                            status: 'ACCRUED',
                            adjustsEntryId: entry.id,
                            accruedAt: now,
                            saleAt: entry.saleAt,
                            // Payable at once: it lands in the next quarterly payout.
                            eligibleAt: now,
                            createdAt: now,
                        },
                        tx,
                    );
                    // Null means this reversal was already posted — the unique
                    // reversal key caught a retry. Nothing more to do.
                    if (!posted) return;
                    resultingEntryId = posted.id;
                    result.clawbackEntryIds.push(posted.id);
                } else {
                    const changed = await this.deps.ledger.markReversed(entry.id, tx);
                    if (changed === 0) return;
                    result.reversedEntryIds.push(entry.id);
                }

                const adjustment = await this.deps.financeLedger.createAdjustment(
                    {
                        id: randomUUID(),
                        targetType: 'ROYALTY_LEDGER_ENTRY',
                        targetId: entry.id,
                        orderId: entry.orderId,
                        amountAdjustment: entry.amount.negated(),
                        currency: entry.currency,
                        reasonCode: input.reasonCode,
                        reason: input.reason,
                        actorId: input.actorId,
                        refundRequestId: input.refundRequestId ?? null,
                        disputeCaseId: input.disputeCaseId ?? null,
                        resultingEntryId,
                        metadata: {
                            originalStatus: entry.status,
                            path: late ? 'NEXT_PAYOUT_DEDUCTION' : 'REVERSAL',
                        } as Prisma.InputJsonValue,
                        createdAt: now,
                    },
                    tx,
                );
                result.adjustmentIds.push(adjustment.id);

                // The expense comes back off the platform's books too, so
                // margin reporting does not keep counting a royalty nobody
                // will be paid.
                await this.deps.financeLedger.post(
                    {
                        id: randomUUID(),
                        orderId: entry.orderId,
                        entryType: 'ADJUSTMENT',
                        direction: 'CREDIT',
                        category: 'ROYALTY_EXPENSE',
                        amount: entry.amount.negated(),
                        currency: entry.currency,
                        adjustsEntryId: entry.id,
                        postingKey: `royalty-expense-reversal:${entry.id}`,
                        description: `Royalty reversed: ${input.reason}`,
                        createdAt: now,
                    },
                    tx,
                );

                await this.deps.audit.record(
                    {
                        eventType: FINANCE_AUDIT_EVENTS.ROYALTY_OVERRIDE,
                        actor: input.actorId
                            ? { type: 'HITBOX_EMPLOYEE', id: input.actorId }
                            : { type: 'SYSTEM', id: null },
                        result: 'SUCCESS',
                        resource: { type: 'RoyaltyLedgerEntry', id: entry.id },
                        beforeState: {
                            status: entry.status,
                            amount: entry.amount.toString(),
                        },
                        afterState: {
                            status: late
                                ? `${entry.status} (deducted from next payout)`
                                : 'REVERSED',
                            adjustmentId: adjustment.id,
                            clawbackEntryId: resultingEntryId,
                            reasonCode: input.reasonCode,
                            reason: input.reason,
                        },
                        correlationId,
                    },
                    { tx },
                );
        });
    }

    /**
     * Manual reversal of ONE entry, from the admin API.
     *
     * Deliberately not "reverse the order": an operator correcting a
     * mis-calculated split on a three-way deal must be able to fix that one
     * posting without cancelling the other two payees' earnings.
     */
    async reverseEntry(input: {
        entry: RoyaltyEntryRow;
        reason: string;
        reasonCode: ReversalInput['reasonCode'];
        actorId: string;
    }): Promise<ReversalResult> {
        if (input.entry.status === 'REVERSED') {
            throw AppError.conflict(
                'This entry has already been reversed.',
                FINANCE_ERROR_CODES.ALREADY_REVERSED,
            );
        }
        const existing = await this.deps.ledger.findByAccrualKey(
            reversalKeyFor(input.entry.id),
        );
        if (existing) {
            throw AppError.conflict(
                'This entry has already been reversed.',
                FINANCE_ERROR_CODES.ALREADY_REVERSED,
                { reversalEntryId: existing.id },
            );
        }

        // Same private path the refund-driven reversal takes. A manual
        // correction and an automatic one must behave identically, and two
        // code paths that "should" agree eventually do not.
        const result: ReversalResult = {
            reversedEntryIds: [],
            clawbackEntryIds: [],
            adjustmentIds: [],
        };
        const correlationId = randomUUID();
        await this.reverseSingle(
            input.entry,
            {
                orderId: input.entry.orderId,
                reason: input.reason,
                reasonCode: input.reasonCode,
                actorId: input.actorId,
                correlationId,
            },
            correlationId,
            result,
        );

        await this.deps.eventBus.publish(FINANCE_EVENTS.ROYALTY_REVERSED, {
            orderId: input.entry.orderId,
            reversedEntryIds: result.reversedEntryIds,
            clawbackEntryIds: result.clawbackEntryIds,
            reasonCode: input.reasonCode,
        });
        return result;
    }
}
