import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@hitbox/database';
import { NOOP_FINANCE_AUDIT } from '../src/domain/interfaces/audit-recorder.port';
import { FinanceScope } from '../src/domain/finance-access';
import type { FinanceAccess } from '../src/domain/finance-access';
import { lastCompletedQuarter, parsePayoutQuarter } from '../src/domain/payout-period';
import { QuarterlyPayoutService } from '../src/service/quarterly-payout.service';
import { RoyaltyAccrualService } from '../src/service/royalty-accrual.service';
import { RoyaltyPayoutService } from '../src/service/royalty-payout.service';

/**
 * The quarterly payout, end to end over an in-memory ledger: accrual at the
 * sale, the 30-day return window, returns before and after payout, and what an
 * artist sees. The ledger fake implements the queries the services rely on
 * with the same rules as the Prisma repository (status, payoutId, eligibleAt
 * cutoff, guarded attach), so a scenario exercises the real service code.
 */

const D = (value: string | number) => new Prisma.Decimal(value);
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;

type Row = Record<string, any>;

function makeLedger() {
    const rows = new Map<string, Row>();
    const adjustments: Row[] = [];
    const matches = (row: Row, where: Row) =>
        Object.entries(where).every(([key, value]) => row[key] === value);

    const ledger = {
        rows,
        adjustments,
        createEntry: jest.fn(async (data: Row) => {
            if ([...rows.values()].some((row) => row.accrualKey === data.accrualKey)) return null;
            rows.set(data.id, { payeeArtist: null, payeeOrganization: null, payoutId: null, paidAt: null, adjustsEntryId: null, ...data });
            return rows.get(data.id) as never;
        }),
        findByAccrualKey: jest.fn(async (key: string) =>
            ([...rows.values()].find((row) => row.accrualKey === key) ?? null) as never),
        findByOrder: jest.fn(async (orderId: string) =>
            [...rows.values()].filter((row) => row.orderId === orderId) as never[]),
        markReversed: jest.fn(async (id: string) => {
            const row = rows.get(id);
            if (!row || row.status !== 'ACCRUED' || row.payoutId !== null) return 0;
            row.status = 'REVERSED';
            return 1;
        }),
        balances: jest.fn(async (where: Row) => {
            const groups = new Map<string, any>();
            for (const row of rows.values()) {
                if (!matches(row, where)) continue;
                const key = [row.payeeType, row.payeeArtistId, row.payeeOrganizationId, row.currency, row.status].join('|');
                const group = groups.get(key) ?? {
                    payeeType: row.payeeType, payeeArtistId: row.payeeArtistId,
                    payeeOrganizationId: row.payeeOrganizationId, currency: row.currency,
                    status: row.status, total: D(0), entryCount: 0,
                };
                group.total = group.total.plus(row.amount);
                group.entryCount += 1;
                groups.set(key, group);
            }
            return [...groups.values()];
        }),
        eligibleEntries: jest.fn(async (filter: Row) =>
            [...rows.values()]
                .filter((row) =>
                    row.status === 'ACCRUED' && row.payoutId === null &&
                    row.currency === filter.currency &&
                    (!filter.payeeArtistId || row.payeeArtistId === filter.payeeArtistId) &&
                    (!filter.payeeOrganizationId || row.payeeOrganizationId === filter.payeeOrganizationId) &&
                    (row.eligibleAt === null || row.eligibleAt < filter.cutoff))
                .sort((a, b) => a.accruedAt - b.accruedAt) as never[]),
        attachToPayout: jest.fn(async (ids: string[], payoutId: string) => {
            let count = 0;
            for (const id of ids) {
                const row = rows.get(id);
                if (row && row.status === 'ACCRUED' && row.payoutId === null) {
                    row.status = 'PENDING_PAYOUT';
                    row.payoutId = payoutId;
                    count += 1;
                }
            }
            return count;
        }),
        markBatchPaid: jest.fn(async (payoutId: string, paidAt: Date) => {
            let count = 0;
            for (const row of rows.values()) {
                if (row.payoutId === payoutId && row.status === 'PENDING_PAYOUT') {
                    row.status = 'PAID';
                    row.paidAt = paidAt;
                    count += 1;
                }
            }
            return count;
        }),
        releaseBatch: jest.fn(async () => 0),
        artistIdForUser: jest.fn(async (userId: string) => (userId === 'artist-user' ? 'artist-123' : null)),
        returnsCountForArtist: jest.fn(async (artistId: string) =>
            new Set(adjustments
                .filter((adj) => adj.reasonCode === 'REFUND_REVERSAL' && rows.get(adj.targetId)?.payeeArtistId === artistId)
                .map((adj) => adj.targetId)).size),
    };
    return ledger;
}

function makePayouts() {
    const payouts = new Map<string, Row>();
    return {
        payouts,
        create: jest.fn(async (data: Row) => {
            const clash = [...payouts.values()].some((p) =>
                p.periodLabel === data.periodLabel && p.payeeArtistId === data.payeeArtistId &&
                p.currency === data.currency && !['FAILED', 'CANCELLED'].includes(p.status));
            if (clash) {
                throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
            }
            payouts.set(data.id, { ...data, approvedById: null, approvedAt: null, gatewayPayoutRef: null, paidAt: null, failureReason: null, payeeArtist: { id: data.payeeArtistId, name: 'Artist' }, payeeOrganization: null });
            return { id: data.id };
        }),
        findById: jest.fn(async (id: string) => (payouts.get(id) ?? null) as never),
        list: jest.fn(async () => ({ total: 0, items: [] })),
        transition: jest.fn(async (input: { id: string; from: string; data: Row }) => {
            const payout = payouts.get(input.id);
            if (!payout || payout.status !== input.from) return 0;
            Object.assign(payout, input.data);
            return 1;
        }),
    };
}

const RULE = {
    id: 'rule-1', organizationId: null, artistId: 'artist-123', collectionId: null, productId: null,
    basis: 'NET_PROFIT' as const, splitType: 'SINGLE', splitConfig: {}, percentage: D('15'),
    payoutThreshold: D('10.00'), payoutFrequency: null,
    effectiveFrom: new Date('2026-01-01'), effectiveTo: null, createdAt: new Date('2026-01-01'),
};

/** A sold unit: $100 sale, $25 cost, 15% of net profit = $11.25. */
const unit = (orderId: string, unitId: string, saleAt: string) => ({
    orderId, status: 'PAID', buyerId: 'buyer-1', organizationId: 'org-1', productId: 'product-456',
    collectionId: null, artistId: 'artist-123', marketId: 'market-us', grossRevenue: '100.00',
    costOfGoods: '25.00', currency: 'USD', quantity: 1, orderLineUnitId: unitId, skuId: `sku-${unitId}`,
    saleAt: new Date(saleAt),
});

const STAFF: FinanceAccess = { userId: 'staff', scope: FinanceScope.GLOBAL, organizationIds: null, canManage: true, canOverride: true };
const ARTIST: FinanceAccess = { userId: 'artist-user', scope: FinanceScope.OWN, organizationIds: [], canManage: false, canOverride: false };

function build(sales: Record<string, ReturnType<typeof unit>[]>) {
    const ledger = makeLedger();
    const payouts = makePayouts();
    const held = { orderIds: [] as string[], unitIds: [] as string[] };
    const financeLedger = {
        post: jest.fn(async (data: Row) => data as never),
        createAdjustment: jest.fn(async (data: Row) => {
            ledger.adjustments.push(data);
            return data as never;
        }),
    };
    const orderRevenue = {
        findAccruableOrderForSku: jest.fn(async () => null),
        findOrderRevenue: jest.fn(async () => null),
        findAccruableUnitsForOrder: jest.fn(async (orderId: string) => (sales[orderId] ?? []) as never),
        listSettledOrderIds: jest.fn(async (input: { to: Date; afterId?: string | null }) =>
            Object.keys(sales)
                .filter((id) => (sales[id] ?? []).some((u) => u.saleAt < input.to))
                .filter((id) => !input.afterId || id > input.afterId)
                .sort()),
    };
    const eventBus = { publish: jest.fn(async () => undefined), subscribe: jest.fn() } as never;
    const prisma = { $transaction: (async (fn: (tx: unknown) => Promise<unknown>) => fn({})) as never } as never;

    const accrual = new RoyaltyAccrualService({
        prisma, rules: { findCandidates: jest.fn(async () => [RULE] as never) } as never,
        ledger: ledger as never, financeLedger: financeLedger as never, orderRevenue,
        eventBus, audit: NOOP_FINANCE_AUDIT, logger: silentLogger,
    });
    const payoutService = new RoyaltyPayoutService({
        prisma, payouts: payouts as never, ledger: ledger as never, financeLedger: financeLedger as never,
        rules: { list: jest.fn(async () => ({ total: 1, items: [RULE] })) } as never,
        eventBus, audit: NOOP_FINANCE_AUDIT, logger: silentLogger,
        openReturns: { heldUnits: jest.fn(async () => held) },
        now: () => new Date(),
    });
    const quarterly = new QuarterlyPayoutService({ accrual, payouts: payoutService, orderRevenue, logger: silentLogger });

    /** Approve and execute every SCHEDULED batch: the money leaves. */
    const payAll = async () => {
        for (const payout of payouts.payouts.values()) {
            if (payout.status !== 'SCHEDULED') continue;
            await payoutService.approve(payout.id, {}, STAFF, 'staff');
            await payoutService.execute(payout.id, { gatewayPayoutRef: `tr_${payout.id}` }, STAFF, 'staff');
        }
    };
    return { ledger, payouts, held, accrual, payoutService, quarterly, payAll };
}

const at = (iso: string) => jest.setSystemTime(new Date(iso));

beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'setInterval'] });
});
afterEach(() => {
    jest.useRealTimers();
});

describe('payout periods', () => {
    it('are calendar quarters in UTC, cut off at the first instant of the next quarter', () => {
        expect(parsePayoutQuarter('2026-Q4')).toEqual({
            start: new Date('2026-10-01T00:00:00Z'), end: new Date('2027-01-01T00:00:00Z'), label: '2026-Q4',
        });
        expect(parsePayoutQuarter('2026-Q5')).toBeNull();
        expect(lastCompletedQuarter(new Date('2027-01-01T06:00:00Z')).label).toBe('2026-Q4');
        expect(lastCompletedQuarter(new Date('2026-12-31T23:59:59Z')).label).toBe('2026-Q3');
    });
});

describe('quarterly artist payout', () => {
    /** Paid at the sale, never claimed: the artist is still paid. */
    it('pays an unclaimed unit once its return window has closed', async () => {
        const t = build({ 'order-a': [unit('order-a', 'u1', '2026-05-01T10:00:00Z')] });
        at('2026-07-01T06:00:00Z');

        const result = await t.quarterly.run();

        expect(result.period.label).toBe('2026-Q2');
        expect(result.catchUp.entriesAccrued).toBe(1);
        expect(result.scheduled).toHaveLength(1);
        expect(result.scheduled[0]).toMatchObject({ amount: '11.25', periodLabel: '2026-Q2', periodStart: '2026-04-01', periodEnd: '2026-06-30' });
    });

    it('leaves a sale still inside its 30-day window at the cutoff for the next quarter', async () => {
        const t = build({
            'order-a': [unit('order-a', 'u1', '2026-05-01T10:00:00Z')],
            'order-b': [unit('order-b', 'u2', '2026-06-15T10:00:00Z')], // window closes 15 July
        });
        at('2026-07-01T06:00:00Z');
        const q2 = await t.quarterly.run();
        expect(q2.scheduled.map((p) => p.amount)).toEqual(['11.25']);
        expect(t.ledger.rows.size).toBe(2); // order-b accrued, just not payable yet

        await t.payAll();
        at('2026-10-01T06:00:00Z');
        const q3 = await t.quarterly.run();
        expect(q3.period.label).toBe('2026-Q3');
        expect(q3.scheduled.map((p) => p.amount)).toEqual(['11.25']);
    });

    /** A return inside the window cancels the royalty before any payout is worked out. */
    it('settles returns before the payout: the payout is net of them', async () => {
        const t = build({
            'order-a': [unit('order-a', 'u1', '2026-04-10T10:00:00Z')],
            'order-b': [unit('order-b', 'u2', '2026-04-12T10:00:00Z')],
        });
        at('2026-04-12T12:00:00Z');
        await t.accrual.accrueForOrder({ orderId: 'order-a' });
        await t.accrual.accrueForOrder({ orderId: 'order-b' });
        at('2026-04-20T12:00:00Z');
        await t.accrual.reverseForOrder({ orderId: 'order-b', reason: 'Returned', reasonCode: 'REFUND_REVERSAL', actorId: 'staff' });

        at('2026-07-01T06:00:00Z');
        const q2 = await t.quarterly.run();
        expect(q2.scheduled.map((p) => [p.amount, p.entryCount])).toEqual([['11.25', 1]]);
    });

    it('holds back a sale whose return is still in flight, and pays it once settled', async () => {
        const t = build({
            'order-a': [unit('order-a', 'u1', '2026-04-10T10:00:00Z')],
            'order-b': [unit('order-b', 'u2', '2026-04-12T10:00:00Z')],
        });
        t.held.unitIds = ['u2'];
        at('2026-07-01T06:00:00Z');
        const q2 = await t.quarterly.run();
        expect(q2.scheduled.map((p) => p.amount)).toEqual(['11.25']);

        // The return was rejected; the sale is paid with the next quarter.
        t.held.unitIds = [];
        await t.payAll();
        at('2026-10-01T06:00:00Z');
        const q3 = await t.quarterly.run();
        expect(q3.scheduled.map((p) => p.amount)).toEqual(['11.25']);
    });

    /**
     * A return after the money was paid is not clawed back from the artist: it
     * is deducted from the next quarterly payout, internally.
     */
    it('deducts a late return from the next quarter', async () => {
        const t = build({
            'order-a': [unit('order-a', 'u1', '2026-04-10T10:00:00Z')],
            'order-b': [unit('order-b', 'u2', '2026-04-11T10:00:00Z')],
            'order-c': [unit('order-c', 'u3', '2026-08-01T10:00:00Z')],
            'order-d': [unit('order-d', 'u4', '2026-08-02T10:00:00Z')],
        });
        at('2026-07-01T06:00:00Z');
        await t.quarterly.run();
        await t.payAll(); // Q2: 22.50 paid

        at('2026-07-20T12:00:00Z');
        const late = await t.accrual.reverseForOrder({ orderId: 'order-a', reason: 'Late return', reasonCode: 'REFUND_REVERSAL', actorId: 'staff' });
        expect(late.clawbackEntryIds).toHaveLength(1);
        // The paid entry and the paid batch are untouched.
        expect([...t.payouts.payouts.values()][0]).toMatchObject({ status: 'PAID', amount: D('22.50') });

        at('2026-10-01T06:00:00Z');
        const q3 = await t.quarterly.run();
        // 2 × 11.25 sold in Q3, less the 11.25 deduction.
        expect(q3.scheduled.map((p) => [p.amount, p.entryCount])).toEqual([['11.25', 3]]);
    });

    it('pays nothing when a deduction exceeds the quarter, and carries the balance forward', async () => {
        const t = build({
            'order-a': [unit('order-a', 'u1', '2026-04-10T10:00:00Z'), unit('order-a', 'u2', '2026-04-10T10:00:00Z')],
            'order-c': [unit('order-c', 'u3', '2026-08-01T10:00:00Z')],
            'order-e': [unit('order-e', 'u5', '2026-11-01T10:00:00Z'), unit('order-e', 'u6', '2026-11-01T10:00:00Z'), unit('order-e', 'u7', '2026-11-01T10:00:00Z')],
        });
        at('2026-07-01T06:00:00Z');
        await t.quarterly.run();
        await t.payAll(); // Q2: 22.50 paid
        at('2026-07-20T12:00:00Z');
        await t.accrual.reverseForOrder({ orderId: 'order-a', reason: 'Late return of both', reasonCode: 'REFUND_REVERSAL', actorId: 'staff' });

        at('2026-10-01T06:00:00Z');
        const q3 = await t.quarterly.run(); // 11.25 − 22.50 < 0
        expect(q3.scheduled).toHaveLength(0);
        expect(q3.skipped[0]?.reason).toMatch(/carried forward/);

        at('2027-01-01T06:00:00Z');
        const q4 = await t.quarterly.run(); // 33.75 + 11.25 − 22.50
        expect(q4.scheduled.map((p) => p.amount)).toEqual(['22.50']);
    });

    it('is safe to run twice for the same quarter', async () => {
        const t = build({ 'order-a': [unit('order-a', 'u1', '2026-05-01T10:00:00Z')] });
        at('2026-07-01T06:00:00Z');
        const first = await t.quarterly.run();
        const second = await t.quarterly.run({ quarter: '2026-Q2' });
        expect(first.scheduled).toHaveLength(1);
        expect(second.scheduled).toHaveLength(0);
        expect(t.payouts.payouts.size).toBe(1);
        expect(t.ledger.rows.size).toBe(1);
    });

    it('refuses a quarter that has not ended', async () => {
        const t = build({});
        at('2026-12-11T12:00:00Z');
        await expect(t.payoutService.schedule({ quarter: '2026-Q4', dryRun: true }, STAFF, 'staff'))
            .rejects.toMatchObject({ statusCode: 400, code: 'FINANCE_INVALID_PERIOD' });
    });
});

describe('what the artist sees', () => {
    it('their balance has a returns count, but no reversed amount, deduction or negative figure', async () => {
        const t = build({
            'order-a': [unit('order-a', 'u1', '2026-04-10T10:00:00Z'), unit('order-a', 'u2', '2026-04-10T10:00:00Z')],
        });
        at('2026-07-01T06:00:00Z');
        await t.quarterly.run();
        await t.payAll();
        at('2026-07-20T12:00:00Z');
        await t.accrual.reverseForOrder({ orderId: 'order-a', reason: 'Late return', reasonCode: 'REFUND_REVERSAL', actorId: 'staff' });

        const [own] = await t.payoutService.balances(ARTIST);
        expect(own).toMatchObject({ paid: '22.50', returns: 2 });
        expect(own).not.toHaveProperty('reversed');
        expect(Number(own!.outstanding)).toBeGreaterThanOrEqual(0);
        // The artist's scope only reaches original sale entries.
        expect(t.ledger.balances).toHaveBeenLastCalledWith({ payeeArtistId: 'artist-123', entryType: 'ORIGINAL' });

        // Staff see the deduction that is waiting for the next payout.
        const [staff] = await t.payoutService.balances(STAFF);
        expect(staff).toMatchObject({ accrued: '-22.50' });
        expect(staff).not.toHaveProperty('returns');
    });
});
