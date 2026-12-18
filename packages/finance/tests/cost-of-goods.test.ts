import { describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@hitbox/database';
import { FinanceScope } from '../src/domain/finance-access';
import type { FinanceAccess } from '../src/domain/finance-access';
import { FinanceLedgerService } from '../src/service/finance-ledger.service';

/**
 * Cost of goods in the platform's books: one COST_OF_GOODS debit per settled
 * order. docs/finance/finance-revenue-ledger.md. The $305 Black Card 5 order
 * on dev cost $100 to make.
 */

const D = (v: string) => new Prisma.Decimal(v);
const STAFF: FinanceAccess = { userId: 's', scope: FinanceScope.GLOBAL, organizationIds: null, canManage: true, canOverride: true };
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;

const ORDER = {
    orderId: 'order-1', status: 'PAID', buyerId: 'b', organizationId: 'org', productId: 'black-card-5',
    collectionId: null, artistId: 'kaze', marketId: 'm-us', grossRevenue: '305.00',
    costOfGoods: '100.00', currency: 'USD', quantity: 1,
};

function build(orders: Record<string, typeof ORDER | null> = { 'order-1': ORDER }, rows: unknown[] = []) {
    const keys = new Set<string>();
    const financeLedger = {
        post: jest.fn(async (data: { postingKey: string }) => {
            if (keys.has(data.postingKey)) return null;
            keys.add(data.postingKey);
            return { ...data } as never;
        }),
        existingPostingKeys: jest.fn(async (ks: string[]) => new Set(ks.filter((k) => keys.has(k)))),
        revenueByCategory: jest.fn(async () => rows),
        orderCount: jest.fn(async () => 1),
    };
    const orderRevenue = {
        findOrderRevenue: jest.fn(async (id: string) => orders[id] ?? null),
        listSettledOrderIds: jest.fn(async ({ afterId }: { afterId?: string | null }) => (afterId ? [] : Object.keys(orders))),
        findAccruableOrderForSku: jest.fn(),
        findAccruableUnitsForOrder: jest.fn(),
    };
    const service = new FinanceLedgerService({
        financeLedger: financeLedger as never, ledger: {} as never,
        eventBus: { publish: jest.fn() } as never, audit: {} as never, logger: silentLogger,
        orderRevenue: orderRevenue as never,
    });
    return { service, financeLedger, orderRevenue };
}

describe('bookCostOfGoods', () => {
    it('books the catalog cost of a settled order as one COST_OF_GOODS debit', async () => {
        const { service, financeLedger } = build();
        await expect(service.bookCostOfGoods('order-1')).resolves.toEqual({ orderId: 'order-1', outcome: 'POSTED', amount: '100.00', currency: 'USD' });

        const data = (financeLedger.post.mock.calls[0] as any[])[0];
        expect(data).toMatchObject({ orderId: 'order-1', category: 'COST_OF_GOODS', direction: 'DEBIT', currency: 'USD', postingKey: 'cogs:order-1' });
        expect(data.amount.toFixed(2)).toBe('100.00');
    });

    it('books once, however often it is asked', async () => {
        const { service, financeLedger } = build();
        await service.bookCostOfGoods('order-1');
        await expect(service.bookCostOfGoods('order-1')).resolves.toMatchObject({ outcome: 'ALREADY_POSTED' });
        expect(financeLedger.post).toHaveBeenCalledTimes(1);
    });

    it('books nothing for an order with no catalog cost, or one not paid', async () => {
        const { service, financeLedger } = build({
            'no-cost': { ...ORDER, orderId: 'no-cost', costOfGoods: null as never },
            pending: { ...ORDER, orderId: 'pending', status: 'PENDING_PAYMENT' },
        });
        await expect(service.bookCostOfGoods('no-cost')).resolves.toMatchObject({ outcome: 'NO_COST' });
        await expect(service.bookCostOfGoods('pending')).resolves.toMatchObject({ outcome: 'NOT_SETTLED' });
        await expect(service.bookCostOfGoods('missing')).resolves.toMatchObject({ outcome: 'NOT_SETTLED' });
        expect(financeLedger.post).not.toHaveBeenCalled();
    });
});

describe('backfillCostOfGoods', () => {
    const orders = { 'order-1': ORDER, 'order-2': { ...ORDER, orderId: 'order-2', costOfGoods: '40.00' } };

    it('a dry run lists the costs and writes nothing', async () => {
        const { service, financeLedger } = build(orders);
        const results = await service.backfillCostOfGoods({ dryRun: true });
        expect(results.map((r) => [r.orderId, r.outcome, r.amount])).toEqual([['order-1', 'POSTED', '100.00'], ['order-2', 'POSTED', '40.00']]);
        expect(financeLedger.post).not.toHaveBeenCalled();
    });

    it('books them, and a second run finds nothing to do', async () => {
        const { service, financeLedger } = build(orders);
        await service.backfillCostOfGoods({ dryRun: false });
        expect(financeLedger.post).toHaveBeenCalledTimes(2);
        await expect(service.backfillCostOfGoods({ dryRun: false })).resolves.toEqual([]);
    });
});

describe('revenueSummary', () => {
    it('counts cost once, from the COST_OF_GOODS line, even when the sale line also carries it', async () => {
        const { service } = build({}, [
            { currency: 'USD', category: 'SALE_REVENUE', amount: D('305.00'), costOfGoods: D('100.00'), gatewayFee: D('0'), count: 1 },
            { currency: 'USD', category: 'COST_OF_GOODS', amount: D('100.00'), costOfGoods: D('100.00'), gatewayFee: D('0'), count: 1 },
            { currency: 'USD', category: 'GATEWAY_FEE', amount: D('9.15'), costOfGoods: D('0'), gatewayFee: D('0'), count: 1 },
        ]);
        const [usd] = await service.revenueSummary({} as never, STAFF);
        expect(usd).toMatchObject({ grossRevenue: '305.00', costOfGoods: '100.00', gatewayFees: '9.15' });
    });
});
