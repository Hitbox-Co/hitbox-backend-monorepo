import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@hitbox/database';
import { NOOP_FINANCE_AUDIT } from '../src/domain/interfaces/audit-recorder.port';
import { RoyaltyAccrualService } from '../src/service/royalty-accrual.service';

const D = (value: string | number) => new Prisma.Decimal(value);

const silentLogger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
} as never;

/**
 * A fake royalty ledger that behaves like the real one in the only way these
 * tests care about: `accrualKey` is UNIQUE, and a collision returns null
 * rather than throwing. That is the idempotency contract the design document
 * asks for, so the fake enforces it rather than assuming it.
 */
function makeLedger() {
    const rows = new Map<string, Record<string, unknown>>();
    const byKey = new Map<string, string>();

    return {
        rows,
        createEntry: jest.fn(async (data: Record<string, unknown>) => {
            const key = data.accrualKey as string;
            if (byKey.has(key)) return null;
            byKey.set(key, data.id as string);
            rows.set(data.id as string, data);
            return data as never;
        }),
        findByAccrualKey: jest.fn(async (key: string) => {
            const id = byKey.get(key);
            return id ? (rows.get(id) as never) : null;
        }),
        // The rows written so far for the order, like the real ledger.
        findByOrder: jest.fn(async (orderId: string) =>
            [...rows.values()].filter((row) => row.orderId === orderId) as never[],
        ),
        markReversed: jest.fn(async () => 1),
        artistIdForUser: jest.fn(async () => null),
    };
}

function makeFinanceLedger() {
    return {
        post: jest.fn(async (data: Record<string, unknown>) => data as never),
        createAdjustment: jest.fn(async (data: Record<string, unknown>) => ({
            ...data,
            id: (data.id as string) ?? 'adj-1',
        }) as never),
    };
}

const SALE_AT = new Date('2026-06-01T14:16:00Z');

/** One sold unit of order-1, as orders' adapter returns it. */
const UNIT = {
    orderId: 'order-1',
    status: 'PAID',
    buyerId: 'buyer-1',
    organizationId: 'org-1',
    productId: 'product-456',
    collectionId: null,
    artistId: 'artist-123',
    marketId: 'market-us',
    grossRevenue: '100.00',
    costOfGoods: '25.00',
    currency: 'USD',
    quantity: 1,
    orderLineUnitId: 'unit-1',
    skuId: 'sku-1',
    saleAt: SALE_AT,
};

const RULE = {
    id: 'rule-1',
    organizationId: null,
    artistId: 'artist-123',
    collectionId: null,
    productId: null,
    basis: 'NET_PROFIT' as const,
    splitType: 'SINGLE',
    splitConfig: {},
    percentage: D('15'),
    payoutThreshold: null,
    payoutFrequency: null,
    effectiveFrom: new Date('2026-01-01'),
    effectiveTo: null,
    createdAt: new Date('2026-01-01'),
};

function build(overrides: {
    units?: (typeof UNIT)[];
    rules?: (typeof RULE)[];
} = {}) {
    const ledger = makeLedger();
    const financeLedger = makeFinanceLedger();
    const publish = jest.fn(async () => undefined);

    const service = new RoyaltyAccrualService({
        prisma: {
            // Every reversal runs in a transaction; the fake just runs the
            // callback, which is enough for assertions about what was written.
            $transaction: (async (fn: (tx: unknown) => Promise<unknown>) => fn({})) as never,
        } as never,
        rules: {
            findCandidates: jest.fn(async () =>
                (overrides.rules ?? [RULE]) as never,
            ),
        } as never,
        ledger: ledger as never,
        financeLedger: financeLedger as never,
        orderRevenue: {
            findAccruableOrderForSku: jest.fn(async () => null),
            findOrderRevenue: jest.fn(async () => null),
            findAccruableUnitsForOrder: jest.fn(async () => (overrides.units ?? [UNIT]) as never),
            listSettledOrderIds: jest.fn(async () => []),
        },
        eventBus: { publish, subscribe: jest.fn() } as never,
        audit: NOOP_FINANCE_AUDIT,
        logger: silentLogger,
    });

    return { service, ledger, financeLedger, publish };
}

describe('accrueForOrder (royalty at the sale)', () => {
    /**
     * The product decision: the artist earns their share at the sale, whether
     * or not the buyer ever taps the tag. Nothing about a claim is needed.
     */
    it('accrues the design document’s $11.25 for an unclaimed unit at the sale', async () => {
        const { service, ledger } = build();

        const result = await service.accrueForOrder({ orderId: 'order-1' });

        expect(result.accrued).toBe(true);
        expect(result.entries.map((entry) => entry.amount)).toEqual(['11.25']);
        const written = [...ledger.rows.values()][0]!;
        expect(written.status).toBe('ACCRUED');
        expect(written.claimId).toBeNull();
        expect(written.orderLineUnitId).toBe('unit-1');
        expect(written.accrualKey).toBe('sale:unit-1:rule:rule-1:payee:artist-123');
        expect((written.netProfit as Prisma.Decimal).toFixed(2)).toBe('75.00');
    });

    it('dates the entry at the sale and makes it payable once the 30-day return window has closed', async () => {
        const { service, ledger } = build();
        await service.accrueForOrder({ orderId: 'order-1' });
        const written = [...ledger.rows.values()][0]!;
        expect(written.saleAt).toEqual(SALE_AT);
        expect(written.accruedAt).toEqual(SALE_AT);
        expect(written.eligibleAt).toEqual(new Date('2026-07-01T14:16:00Z'));
    });

    it('resolves the rule at the sale time, not now', async () => {
        const later = { ...RULE, id: 'rule-late', percentage: D('50'), effectiveFrom: new Date('2026-06-15') };
        const { service } = build({ rules: [RULE, later] });
        const result = await service.accrueForOrder({ orderId: 'order-1' });
        expect(result.entries.map((entry) => entry.amount)).toEqual(['11.25']);
    });

    it('writes one entry per unit sold', async () => {
        const { service, ledger } = build({
            units: [UNIT, { ...UNIT, orderLineUnitId: 'unit-2', skuId: 'sku-2' }],
        });
        const result = await service.accrueForOrder({ orderId: 'order-1' });
        expect(result.entries).toHaveLength(2);
        expect(ledger.rows.size).toBe(2);
    });

    /** A replayed payment event and the quarterly catch-up must not pay twice. */
    it('is idempotent: the same sale accrues once, however many times it arrives', async () => {
        const { service, ledger } = build();
        const first = await service.accrueForOrder({ orderId: 'order-1' });
        const second = await service.accrueForOrder({ orderId: 'order-1' });
        expect(first.accrued).toBe(true);
        expect(second).toMatchObject({ accrued: false, reason: 'ALREADY_ACCRUED' });
        expect(ledger.rows.size).toBe(1);
    });

    /**
     * The cutover: a unit that already accrued at the claim (old rule, no unit
     * id on the entry) must not accrue a second time at the sale.
     */
    it('skips a unit that already accrued at the claim before the change', async () => {
        const { service, ledger } = build();
        ledger.rows.set('legacy', {
            id: 'legacy', orderId: 'order-1', skuId: 'sku-1', orderLineUnitId: null,
            claimId: 'claim-1', entryType: 'ORIGINAL', status: 'PAID',
            accrualKey: 'claim:claim-1:rule:rule-1:payee:artist-123',
        });
        const result = await service.accrueForOrder({ orderId: 'order-1' });
        expect(result.accrued).toBe(false);
        expect(ledger.rows.size).toBe(1);
    });

    it('does not re-accrue a unit whose royalty a return already cancelled', async () => {
        const { service, ledger } = build();
        ledger.rows.set('gone', {
            id: 'gone', orderId: 'order-1', skuId: 'sku-1', orderLineUnitId: 'unit-1',
            entryType: 'ORIGINAL', status: 'REVERSED', accrualKey: 'x',
        });
        expect((await service.accrueForOrder({ orderId: 'order-1' })).accrued).toBe(false);
    });

    it('accrues nothing, without throwing, when the order is not settled', async () => {
        const { service, ledger } = build({ units: [] });
        const result = await service.accrueForOrder({ orderId: 'order-1' });
        expect(result).toMatchObject({ accrued: false, reason: 'NO_ORDER' });
        expect(ledger.rows.size).toBe(0);
    });

    it('accrues nothing when no royalty rule is in force', async () => {
        const { service, ledger } = build({ rules: [] });
        const result = await service.accrueForOrder({ orderId: 'order-1' });
        expect(result.reason).toBe('NO_RULE');
        expect(ledger.rows.size).toBe(0);
    });

    it('books the royalty as an expense on the platform ledger', async () => {
        const { service, financeLedger } = build();
        await service.accrueForOrder({ orderId: 'order-1' });
        const posted = financeLedger.post.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(posted.category).toBe('ROYALTY_EXPENSE');
        expect(posted.direction).toBe('DEBIT');
        expect(String(posted.postingKey)).toMatch(/^royalty-expense:/);
    });

    it('writes one entry per payee on a multi-party split', async () => {
        const { service } = build({
            rules: [
                {
                    ...RULE,
                    percentage: null as never,
                    splitConfig: {
                        splits: [
                            { payeeType: 'ARTIST', artistId: 'artist-123', percentage: 10 },
                            { payeeType: 'ORGANIZATION', organizationId: 'org-1', percentage: 5 },
                        ],
                    },
                },
            ],
        });
        const result = await service.accrueForOrder({ orderId: 'order-1' });
        expect(result.entries.map((entry) => entry.amount)).toEqual(['7.50', '3.75']);
    });
});

describe('reverseForOrder', () => {
    const ACCRUED_ENTRY = {
        id: 'entry-1',
        orderId: 'order-1',
        ruleId: 'rule-1',
        skuId: 'sku-1',
        claimId: null,
        orderLineUnitId: 'unit-1',
        accrualKey: 'sale:unit-1:rule:rule-1:payee:artist-123',
        payeeType: 'ARTIST' as const,
        payeeArtistId: 'artist-123',
        payeeOrganizationId: null,
        basis: 'NET_PROFIT' as const,
        percentage: D('15'),
        grossRevenue: D('100'),
        costOfGoods: D('25'),
        netProfit: D('75'),
        amount: D('11.25'),
        currency: 'USD' as const,
        entryType: 'ORIGINAL' as const,
        status: 'ACCRUED' as const,
        adjustsEntryId: null,
        payoutId: null,
        accruedAt: new Date(),
        saleAt: new Date('2026-06-01'),
        eligibleAt: new Date('2026-07-01'),
        paidAt: null,
        createdAt: new Date(),
        payeeArtist: null,
        payeeOrganization: null,
    };

    const REVERSAL = {
        orderId: 'order-1',
        reason: 'NFC tag not responding (defective)',
        reasonCode: 'REFUND_REVERSAL' as const,
        actorId: 'admin-1',
        refundRequestId: 'refund-1',
    };

    /**
     * The document's day-21 step: the original royalty entry is NEVER deleted;
     * the refund creates an adjustment entry linking back to it.
     */
    it('marks an unpaid accrual REVERSED and writes an adjustment pointing at it', async () => {
        const { service, ledger, financeLedger } = build();
        ledger.findByOrder.mockResolvedValue([ACCRUED_ENTRY] as never);

        const result = await service.reverseForOrder(REVERSAL);

        expect(result.reversedEntryIds).toEqual(['entry-1']);
        expect(result.clawbackEntryIds).toHaveLength(0);
        expect(ledger.markReversed).toHaveBeenCalledWith('entry-1', expect.anything());

        const adjustment = financeLedger.createAdjustment.mock.calls[0]?.[0] as Record<
            string,
            unknown
        >;
        expect(adjustment.targetType).toBe('ROYALTY_LEDGER_ENTRY');
        expect(adjustment.targetId).toBe('entry-1');
        expect((adjustment.amountAdjustment as Prisma.Decimal).toFixed(2)).toBe('-11.25');
        expect(adjustment.refundRequestId).toBe('refund-1');
    });

    /**
     * A late return (after the payout): nothing is taken back from the artist
     * directly. A negative entry is posted, payable at once, so it is deducted
     * from the next quarterly payout.
     */
    it('deducts a late return from the next payout when the royalty was already paid', async () => {
        const { service, ledger } = build();
        ledger.findByOrder.mockResolvedValue([
            { ...ACCRUED_ENTRY, status: 'PAID' },
        ] as never);

        const result = await service.reverseForOrder(REVERSAL);

        expect(result.reversedEntryIds).toHaveLength(0);
        expect(result.clawbackEntryIds).toHaveLength(1);
        expect(ledger.markReversed).not.toHaveBeenCalled();

        const clawback = [...ledger.rows.values()][0];
        expect(clawback?.entryType).toBe('ADJUSTMENT');
        expect(clawback?.adjustsEntryId).toBe('entry-1');
        expect((clawback?.amount as Prisma.Decimal).toFixed(2)).toBe('-11.25');
        // ACCRUED and payable now, so it lands in the payee's next quarterly batch.
        expect(clawback?.status).toBe('ACCRUED');
        expect(clawback?.eligibleAt).toBeInstanceOf(Date);
        expect((clawback?.eligibleAt as Date).getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('treats a return on an entry already in a scheduled batch as late, leaving the batch intact', async () => {
        const { service, ledger } = build();
        ledger.findByOrder.mockResolvedValue([
            { ...ACCRUED_ENTRY, status: 'PENDING_PAYOUT', payoutId: 'payout-1' },
        ] as never);

        const result = await service.reverseForOrder(REVERSAL);

        expect(ledger.markReversed).not.toHaveBeenCalled();
        expect(result.clawbackEntryIds).toHaveLength(1);
    });

    /** Packing can swap the unit on a line; the unit row id still finds the royalty. */
    it('matches units by order-line unit id, falling back to sku for entries without one', async () => {
        const { service, ledger } = build();
        ledger.findByOrder.mockResolvedValue([
            { ...ACCRUED_ENTRY, skuId: 'sku-swapped-away' },
            { ...ACCRUED_ENTRY, id: 'entry-2', orderLineUnitId: 'unit-2', skuId: 'sku-2', accrualKey: 'k2' },
            { ...ACCRUED_ENTRY, id: 'entry-3', orderLineUnitId: null, skuId: 'sku-3', accrualKey: 'k3' },
        ] as never);

        const result = await service.reverseForOrder({
            ...REVERSAL,
            orderLineUnitIds: ['unit-1'],
            skuIds: ['sku-1', 'sku-3'],
        });

        expect(result.reversedEntryIds).toEqual(['entry-1', 'entry-3']);
    });

    /** A refund of one unit takes back that unit's royalty, not the order's. */
    it('reverses only the units it is told to, leaving the other royalties of the order alone', async () => {
        const { service, ledger } = build();
        ledger.findByOrder.mockResolvedValue([
            ACCRUED_ENTRY,
            { ...ACCRUED_ENTRY, id: 'entry-2', orderLineUnitId: null, skuId: 'sku-2', claimId: 'claim-2', accrualKey: 'claim:claim-2:rule:rule-1:payee:artist-123' },
            { ...ACCRUED_ENTRY, id: 'entry-3', orderLineUnitId: null, skuId: null, accrualKey: 'legacy' },
        ] as never);

        const result = await service.reverseForOrder({ ...REVERSAL, skuIds: ['sku-2'] });

        expect(result.reversedEntryIds).toEqual(['entry-2']);
        expect(ledger.markReversed).toHaveBeenCalledTimes(1);
        expect(ledger.markReversed).toHaveBeenCalledWith('entry-2', expect.anything());
    });

    it('with no units named, reverses the whole order as before', async () => {
        const { service, ledger } = build();
        ledger.findByOrder.mockResolvedValue([
            ACCRUED_ENTRY,
            { ...ACCRUED_ENTRY, id: 'entry-2', skuId: 'sku-2', accrualKey: 'k2' },
        ] as never);
        const result = await service.reverseForOrder(REVERSAL);
        expect(result.reversedEntryIds).toEqual(['entry-1', 'entry-2']);
    });

    it('skips an entry that was already reversed', async () => {
        const { service, ledger } = build();
        ledger.findByOrder.mockResolvedValue([
            { ...ACCRUED_ENTRY, status: 'REVERSED' },
        ] as never);

        const result = await service.reverseForOrder(REVERSAL);

        expect(result.reversedEntryIds).toHaveLength(0);
        expect(result.clawbackEntryIds).toHaveLength(0);
    });

    it('credits the royalty expense back so margin stops counting it', async () => {
        const { service, ledger, financeLedger } = build();
        ledger.findByOrder.mockResolvedValue([ACCRUED_ENTRY] as never);

        await service.reverseForOrder(REVERSAL);

        const posted = financeLedger.post.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(posted.category).toBe('ROYALTY_EXPENSE');
        expect(posted.direction).toBe('CREDIT');
        expect((posted.amount as Prisma.Decimal).toFixed(2)).toBe('-11.25');
    });
});
