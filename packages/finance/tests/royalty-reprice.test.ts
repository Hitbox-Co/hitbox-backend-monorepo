import { describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@hitbox/database';
import { NOOP_FINANCE_AUDIT } from '../src/domain/interfaces/audit-recorder.port';
import { RoyaltyAccrualService } from '../src/service/royalty-accrual.service';

/**
 * POST /admin/finance/royalty-entries/:entryId/reprice. The case from dev: Black
 * Card 5 accrued at the Tee's drop rule (45% of gross) instead of the artist's
 * default (35% of net), before `ruleMatchesSale` was added.
 */

const D = (value: string | number) => new Prisma.Decimal(value);
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;

const SALE_AT = new Date('2026-12-18T13:14:00Z');
const ELIGIBLE_AT = new Date('2027-01-17T13:14:00Z');

const UNIT = {
    orderId: 'order-1', status: 'PAID', buyerId: 'buyer-1', organizationId: 'org-1',
    productId: 'black-card-5', collectionId: 'col-1', artistId: 'kaze', marketId: 'm-us',
    grossRevenue: '300.00', costOfGoods: '100.00', currency: 'USD', quantity: 1,
    orderLineUnitId: 'unit-1', skuId: 'sku-1', saleAt: SALE_AT,
};

const rule = (over: Record<string, unknown>) => ({
    id: 'x', organizationId: 'org-1', artistId: 'kaze', collectionId: null, productId: null,
    basis: 'NET_PROFIT', splitType: 'SINGLE', splitConfig: {}, percentage: D('35'),
    payoutThreshold: null, payoutFrequency: null,
    effectiveFrom: new Date('2026-04-17'), effectiveTo: null, createdAt: new Date('2026-04-17'),
    ...over,
});
const ARTIST_DEFAULT = rule({ id: 'artist-35-net' });
const TEE_RULE = rule({ id: 'tee-45-gross', productId: 'tee', basis: 'GROSS_REVENUE', percentage: D('45') });

/** The entry the bug wrote: $135.00 = 45% of $300 gross. */
const wrongEntry = (over: Record<string, unknown> = {}) => ({
    id: 'wrong-1', orderId: 'order-1', ruleId: 'tee-45-gross', skuId: 'sku-1', claimId: null,
    orderLineUnitId: 'unit-1', accrualKey: 'sale:unit-1:rule:tee-45-gross:payee:kaze',
    payeeType: 'ARTIST', payeeArtistId: 'kaze', payeeOrganizationId: null,
    basis: 'GROSS_REVENUE', percentage: D('45'), grossRevenue: D('300'), costOfGoods: D('100'), netProfit: D('200'),
    amount: D('135'), currency: 'USD', entryType: 'ORIGINAL', status: 'ACCRUED', payoutId: null,
    saleAt: SALE_AT, eligibleAt: ELIGIBLE_AT, accruedAt: SALE_AT,
    ...over,
});

function build(opts: { entries?: Record<string, unknown>[]; units?: unknown[]; rules?: unknown[] } = {}) {
    const rows = new Map<string, Record<string, unknown>>();
    const byKey = new Map<string, string>();
    for (const e of opts.entries ?? [wrongEntry()]) { rows.set(e.id as string, { ...e }); byKey.set(e.accrualKey as string, e.id as string); }
    const ledger = {
        rows,
        createEntry: jest.fn(async (data: Record<string, unknown>) => {
            if (byKey.has(data.accrualKey as string)) return null;
            byKey.set(data.accrualKey as string, data.id as string);
            rows.set(data.id as string, { ...data });
            return data as never;
        }),
        findByAccrualKey: jest.fn(async (key: string) => (byKey.has(key) ? rows.get(byKey.get(key)!) : null) as never),
        findByOrder: jest.fn(async (orderId: string) => [...rows.values()].filter((r) => r.orderId === orderId) as never[]),
        markReversed: jest.fn(async (id: string) => {
            const row = rows.get(id)!;
            if (row.status !== 'ACCRUED') return 0;
            row.status = 'REVERSED';
            return 1;
        }),
    };
    const financeLedger = {
        post: jest.fn(async (data: Record<string, unknown>) => data as never),
        createAdjustment: jest.fn(async (data: Record<string, unknown>) => data as never),
    };
    const publish = jest.fn(async () => undefined);
    const service = new RoyaltyAccrualService({
        prisma: { $transaction: (async (fn: (tx: unknown) => Promise<unknown>) => fn({})) as never } as never,
        // Like the real query: ORs the scopes, so the Tee rule comes back too.
        rules: { findCandidates: jest.fn(async () => (opts.rules ?? [ARTIST_DEFAULT, TEE_RULE]) as never) } as never,
        ledger: ledger as never,
        financeLedger: financeLedger as never,
        orderRevenue: {
            findAccruableOrderForSku: jest.fn(async () => null),
            findOrderRevenue: jest.fn(async () => null),
            findAccruableUnitsForOrder: jest.fn(async () => (opts.units ?? [UNIT]) as never),
            listSettledOrderIds: jest.fn(async () => []),
        },
        eventBus: { publish, subscribe: jest.fn() } as never,
        audit: NOOP_FINANCE_AUDIT,
        logger: silentLogger,
    });
    return { service, ledger, financeLedger, publish };
}

const entryRow = (ledger: { rows: Map<string, Record<string, unknown>> }, id = 'wrong-1') => ledger.rows.get(id) as never;

describe('repriceEntry', () => {
    it('a dry run shows the before and after and writes nothing', async () => {
        const { service, ledger, financeLedger } = build();
        const result = await service.repriceEntry({ entry: entryRow(ledger), reason: 'wrong rule', actorId: 'admin-1', dryRun: true });

        expect(result.from).toEqual([expect.objectContaining({ entryId: 'wrong-1', ruleId: 'tee-45-gross', amount: '135.00' })]);
        // 35% of net (300 − 100) = 70.00.
        expect(result.to).toEqual([expect.objectContaining({ entryId: null, ruleId: 'artist-35-net', basis: 'NET_PROFIT', percentage: '35.000', amount: '70.00', payeeId: 'kaze' })]);
        expect(ledger.createEntry).not.toHaveBeenCalled();
        expect(ledger.markReversed).not.toHaveBeenCalled();
        expect(financeLedger.post).not.toHaveBeenCalled();
    });

    it('reverses the wrong entry and accrues the right one, with the sale’s own dates', async () => {
        const { service, ledger, financeLedger, publish } = build();
        const result = await service.repriceEntry({ entry: entryRow(ledger), reason: 'wrong rule', actorId: 'admin-1' });

        expect(result.reversedEntryIds).toEqual(['wrong-1']);
        expect(ledger.rows.get('wrong-1')!.status).toBe('REVERSED');
        expect(result.createdEntryIds).toHaveLength(1);
        const created = ledger.rows.get(result.createdEntryIds[0]!)!;
        expect(created).toMatchObject({
            ruleId: 'artist-35-net', entryType: 'ORIGINAL', status: 'ACCRUED', orderLineUnitId: 'unit-1',
            accrualKey: 'sale:unit-1:rule:artist-35-net:payee:kaze', saleAt: SALE_AT, eligibleAt: ELIGIBLE_AT,
        });
        expect((created.amount as Prisma.Decimal).toFixed(2)).toBe('70.00');
        expect(result.to[0]!.entryId).toBe(created.id);

        expect(financeLedger.createAdjustment).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: 'RULE_CORRECTION', targetId: 'wrong-1' }), {});
        expect(financeLedger.post.mock.calls.map((c) => [(c[0] as any).direction, (c[0] as any).amount.toFixed(2)]))
            .toEqual([['CREDIT', '-135.00'], ['DEBIT', '70.00']]);
        expect(publish).toHaveBeenCalledWith('finance.royalty.reversed', expect.objectContaining({ reasonCode: 'RULE_CORRECTION' }));
        expect(publish).toHaveBeenCalledWith('finance.royalty.accrued', expect.objectContaining({ orderId: 'order-1' }));

        // The quarterly catch-up must not accrue the unit a third time.
        await expect(service.accrueForOrder({ orderId: 'order-1' })).resolves.toMatchObject({ accrued: false, reason: 'ALREADY_ACCRUED' });
        // And re-pricing again finds nothing to change.
        await expect(service.repriceEntry({ entry: entryRow(ledger, created.id as string), reason: 'again', actorId: 'admin-1' }))
            .rejects.toMatchObject({ code: 'FINANCE_REPRICE_UNCHANGED' });
    });

    it('an entry already paid is deducted from the next payout, and the right one accrued', async () => {
        const { service, ledger } = build({ entries: [wrongEntry({ status: 'PAID', payoutId: 'payout-1' })] });
        const result = await service.repriceEntry({ entry: entryRow(ledger), reason: 'wrong rule', actorId: 'admin-1' });

        expect(result.reversedEntryIds).toEqual([]);
        expect(result.clawbackEntryIds).toHaveLength(1);
        const clawback = ledger.rows.get(result.clawbackEntryIds[0]!)!;
        expect((clawback.amount as Prisma.Decimal).toFixed(2)).toBe('-135.00');
        expect(clawback.accrualKey).toBe('reversal:wrong-1');
        expect(result.createdEntryIds).toHaveLength(1);
    });

    it('refuses an entry already priced by the right rule', async () => {
        const right = wrongEntry({ id: 'ok-1', ruleId: 'artist-35-net', accrualKey: 'sale:unit-1:rule:artist-35-net:payee:kaze', amount: D('70'), basis: 'NET_PROFIT', percentage: D('35') });
        const { service, ledger } = build({ entries: [right] });
        await expect(service.repriceEntry({ entry: entryRow(ledger, 'ok-1'), reason: 'x', actorId: 'admin-1' }))
            .rejects.toMatchObject({ code: 'FINANCE_REPRICE_UNCHANGED' });
    });

    it('refuses a unit that was refunded, a reversed entry, and an adjustment', async () => {
        const refunded = build({ units: [] });
        await expect(refunded.service.repriceEntry({ entry: entryRow(refunded.ledger), reason: 'x', actorId: 'a' }))
            .rejects.toMatchObject({ code: 'FINANCE_NOT_ACCRUABLE' });

        const reversed = build({ entries: [wrongEntry({ status: 'REVERSED' })] });
        await expect(reversed.service.repriceEntry({ entry: entryRow(reversed.ledger), reason: 'x', actorId: 'a' }))
            .rejects.toMatchObject({ code: 'FINANCE_ALREADY_REVERSED' });

        const adjustment = build({ entries: [wrongEntry({ entryType: 'ADJUSTMENT' })] });
        await expect(adjustment.service.repriceEntry({ entry: entryRow(adjustment.ledger), reason: 'x', actorId: 'a' }))
            .rejects.toMatchObject({ code: 'FINANCE_INVALID_TRANSITION' });
    });

    it('refuses when no rule is in force for the sale', async () => {
        const { service, ledger } = build({ rules: [TEE_RULE] });
        await expect(service.repriceEntry({ entry: entryRow(ledger), reason: 'x', actorId: 'a' }))
            .rejects.toMatchObject({ code: 'FINANCE_NO_RULE' });
        expect(ledger.rows.get('wrong-1')!.status).toBe('ACCRUED');
    });
});
