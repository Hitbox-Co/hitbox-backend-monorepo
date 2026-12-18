import { describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@hitbox/database';
import { FinanceScope } from '../src/domain/finance-access';
import type { FinanceAccess } from '../src/domain/finance-access';
import { FinanceLedgerService } from '../src/service/finance-ledger.service';

/** Stripe's processing fee in the finance ledger. docs/finance/payments-and-webhooks.md. */

const D = (v: string) => new Prisma.Decimal(v);
const STAFF: FinanceAccess = { userId: 's', scope: FinanceScope.GLOBAL, organizationIds: null, canManage: true, canOverride: true };

function build(rows: unknown[] = []) {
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
    const service = new FinanceLedgerService({
        financeLedger: financeLedger as never, ledger: {} as never,
        eventBus: { publish: jest.fn() } as never, audit: {} as never, logger: {} as never,
    });
    return { service, financeLedger };
}

describe('postGatewayFee', () => {
    it('books one GATEWAY_FEE debit per payment', async () => {
        const { service, financeLedger } = build();
        const input = { orderId: 'order-1', paymentTransactionId: 'txn-1', amount: '9.15', currency: 'USD' };
        await expect(service.postGatewayFee(input)).resolves.toMatchObject({ posted: true });
        await expect(service.postGatewayFee(input)).resolves.toMatchObject({ posted: false });

        const data = (financeLedger.post.mock.calls[0] as any[])[0];
        expect(data).toMatchObject({ category: 'GATEWAY_FEE', direction: 'DEBIT', currency: 'USD', postingKey: 'gateway-fee:txn-1' });
        expect(data.amount.toFixed(2)).toBe('9.15');
        await expect(service.gatewayFeesPosted(['txn-1', 'txn-2'])).resolves.toEqual(new Set(['txn-1']));
    });
});

describe('revenueSummary', () => {
    it('counts a fee once, from the GATEWAY_FEE line, even when the sale line also carries it', async () => {
        const { service } = build([
            // Older sale lines (and the old seed) also set gatewayFee on the sale row.
            { currency: 'USD', category: 'SALE_REVENUE', amount: D('305.00'), costOfGoods: D('0'), gatewayFee: D('9.15'), count: 1 },
            { currency: 'USD', category: 'GATEWAY_FEE', amount: D('9.15'), costOfGoods: D('0'), gatewayFee: D('0'), count: 1 },
        ]);
        const [usd] = await service.revenueSummary({} as never, STAFF);
        expect(usd).toMatchObject({ currency: 'USD', grossRevenue: '305.00', gatewayFees: '9.15' });
    });
});
