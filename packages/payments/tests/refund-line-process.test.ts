import { describe, expect, it, jest } from '@jest/globals';
import { PAYMENTS_ERROR_CODES, PAYMENT_EVENTS } from '../src/constants/payments.constant';
import { RefundService } from '../src/service/refund.service';

/**
 * Executing a refund against one order line: the balance is claimed BEFORE the money
 * moves (and given back if it does not), only the units the refund takes back are
 * revoked and released, the order becomes REFUNDED only when everything charged has
 * been refunded, and the artist's royalty is only reversed then.
 */

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;
const dec = (v: string) => ({ toFixed: () => v });
const ACCESS = { userId: 'admin-1', scope: 'GLOBAL', organizationIds: null, canManage: true, canConfigure: false, canRefund: true } as never;
const LINE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

interface Unit { unitId: string; skuId: string; claimId: string | null; released: boolean }
const units = (...u: Partial<Unit>[]): Unit[] => u.map((x, i) => ({ unitId: `u${i + 1}`, skuId: `sku-${i + 1}`, claimId: null, released: false, ...x }));

function build(opts: {
    amount?: string;
    quantity?: number | null;
    returned?: boolean;
    condition?: string | null;
    units?: Unit[];
    /** What reserveRefund answers. */
    reserve?: Record<string, unknown>;
    gatewayFails?: boolean;
    transitionResult?: number;
    revokeFails?: boolean;
    revoked?: boolean;
    withoutLines?: boolean;
    gatewayRefundIdGiven?: boolean;
} = {}) {
    const calls: string[] = [];
    const refund = {
        id: 'r1', orderId: 'o1', orderLineId: opts.withoutLines ? null : LINE, quantity: opts.quantity ?? null,
        status: 'APPROVED', amount: dec(opts.amount ?? '2000.00'), currency: 'INR',
        reason: 'Changed mind', reasonCode: 'BUYER_CHANGED_MIND', physicalReturnRequired: true,
        physicalReturnConfirmedAt: opts.returned ? new Date('2026-12-03T00:00:00Z') : null,
        nfcTagCondition: opts.condition === undefined ? 'INTACT' : opts.condition,
    };
    const refunds = {
        list: jest.fn(async () => ({ total: 1, items: [refund] })),
        transition: jest.fn(async () => opts.transitionResult ?? 1),
        setGatewayStatus: jest.fn(async () => 1),
    };
    const orders = {
        findOrderSummary: jest.fn(async () => ({
            orderId: 'o1', buyerId: 'buyer-1', status: 'DELIVERED', organizationId: null, skuId: null, claimId: null,
            amount: '6000.00', refundedAmount: '0.00', lineCount: opts.withoutLines ? 0 : 3, currency: 'INR', gateway: 'STRIPE',
            lines: opts.withoutLines ? [] : [{ id: LINE, position: 2, quantity: 2, lineTotal: '2000.00', refundedAmount: '0.00' }],
        })),
        reserveRefund: jest.fn(async () => {
            calls.push('reserve');
            return opts.reserve ?? {
                ok: true, orderLineId: LINE, lineRefunded: '2000.00', lineFullyRefunded: true,
                orderRefunded: '2000.00', orderFullyRefunded: false,
            };
        }),
        releaseRefund: jest.fn(async () => { calls.push('release'); }),
        findLineUnits: jest.fn(async () => ({
            orderLineId: LINE, quantity: 2, lineTotal: '2000.00', refundedAmount: '0.00', units: opts.units ?? units({}, {}),
        })),
        markRefunded: jest.fn(async () => { calls.push('markRefunded'); return true; }),
    };
    const gateway = {
        createRefund: jest.fn(async () => {
            calls.push('gateway');
            if (opts.gatewayFails) throw new Error('stripe is down');
            return { gatewayRefundId: 're_1', settled: false };
        }),
    };
    const claims = {
        revokeClaim: jest.fn(async () => {
            calls.push('revokeClaim');
            if (opts.revokeFails) throw new Error('claims down');
            return { revoked: opts.revoked ?? false, claimId: null, ledgerEntryId: null };
        }),
    };
    const finance = { postRefund: jest.fn(async () => { calls.push('postRefund'); }) };
    const royalties = { reverseForOrder: jest.fn(async () => { calls.push('royalty'); }) };
    const eventBus = { publish: jest.fn(async () => undefined) };
    const audit = { record: jest.fn(async () => undefined) };
    const service = new RefundService({
        refunds: refunds as never,
        payments: { findSettledForOrder: jest.fn(async () => ({ gatewayRef: 'pi_1', gateway: 'STRIPE' })) } as never,
        gatewayConfigs: { resolve: jest.fn(async () => ({ credentialsRef: 'secrets://stripe' })) } as never,
        orders: orders as never,
        finance: finance as never,
        royalties: royalties as never,
        claims: claims as never,
        gateway: gateway as never,
        returnWindowDays: 10,
        eventBus: eventBus as never,
        audit: audit as never,
        logger: silentLogger,
    });
    jest.spyOn(service, 'getById').mockResolvedValue({} as never);
    const run = () => service.process('r1', (opts.gatewayRefundIdGiven ? { gatewayRefundId: 're_dash' } : {}) as never, ACCESS);
    return { run, orders, gateway, claims, finance, royalties, refunds, eventBus, audit, calls };
}

describe('process: the balance is claimed before the money moves', () => {
    it('reserves this refund\'s amount on its line, then asks the provider, in that order', async () => {
        const t = build();
        await t.run();
        expect(t.orders.reserveRefund).toHaveBeenCalledWith({ orderId: 'o1', orderLineId: LINE, amount: '2000.00' });
        expect(t.calls.indexOf('reserve')).toBeLessThan(t.calls.indexOf('gateway'));
        expect(t.gateway.createRefund).toHaveBeenCalledWith(expect.objectContaining({
            amount: '2000.00', idempotencyKey: 'refund:r1',
            metadata: { refundRequestId: 'r1', orderId: 'o1' },
        }));
    });

    it('over the line\'s balance, or the order\'s: nothing is sent to the provider', async () => {
        for (const reason of ['LINE_BALANCE', 'ORDER_BALANCE'] as const) {
            const t = build({ reserve: { ok: false, reason } });
            await expect(t.run()).rejects.toMatchObject({ statusCode: 400, code: PAYMENTS_ERROR_CODES.AMOUNT_EXCEEDS_CAPTURE });
            expect(t.gateway.createRefund).not.toHaveBeenCalled();
            expect(t.orders.releaseRefund).not.toHaveBeenCalled(); // nothing was claimed, so nothing to give back
            expect(t.orders.markRefunded).not.toHaveBeenCalled();
        }
    });

    it('a line that is not on the order is its own error', async () => {
        const t = build({ reserve: { ok: false, reason: 'LINE_NOT_FOUND' } });
        await expect(t.run()).rejects.toMatchObject({ code: PAYMENTS_ERROR_CODES.ORDER_LINE_NOT_FOUND });
    });

    it('if the provider refuses, the claimed balance is given back and the refund stays approved to retry', async () => {
        const t = build({ gatewayFails: true });
        await expect(t.run()).rejects.toThrow('stripe is down');
        expect(t.orders.releaseRefund).toHaveBeenCalledWith({ orderId: 'o1', orderLineId: LINE, amount: '2000.00' });
        expect(t.refunds.transition).not.toHaveBeenCalled(); // never became PROCESSED
        expect(t.orders.markRefunded).not.toHaveBeenCalled();
        expect(t.finance.postRefund).not.toHaveBeenCalled();
    });

    it('if a second operator already executed it, this attempt gives back the claim it made (no double count)', async () => {
        const t = build({ transitionResult: 0 });
        await expect(t.run()).rejects.toMatchObject({ statusCode: 409, code: PAYMENTS_ERROR_CODES.INVALID_TRANSITION });
        expect(t.orders.releaseRefund).toHaveBeenCalledTimes(1);
        expect(t.orders.markRefunded).not.toHaveBeenCalled();
    });

    it('a refund paid in the provider dashboard is claimed against the balance too, with no provider call', async () => {
        const t = build({ gatewayRefundIdGiven: true });
        await t.run();
        expect(t.orders.reserveRefund).toHaveBeenCalledTimes(1);
        expect(t.gateway.createRefund).not.toHaveBeenCalled();
    });
});

describe('process: which units come back', () => {
    it('a refund that clears the line takes every remaining unit: claims revoked, then released', async () => {
        const t = build({ units: units({ claimId: 'c1' }, { claimId: 'c2' }), returned: true });
        await t.run();
        expect(t.claims.revokeClaim).toHaveBeenCalledTimes(2);
        expect(t.claims.revokeClaim).toHaveBeenCalledWith(expect.objectContaining({ skuId: 'sku-1', claimId: 'c1' }));
        expect(t.claims.revokeClaim).toHaveBeenCalledWith(expect.objectContaining({ skuId: 'sku-2', claimId: 'c2' }));
        expect(t.orders.markRefunded).toHaveBeenCalledWith(expect.objectContaining({
            orderLineId: LINE, releaseSkuIds: ['sku-1', 'sku-2'], unitReturned: true,
        }));
        // Tags are settled before the units are let go.
        expect(t.calls.lastIndexOf('revokeClaim')).toBeLessThan(t.calls.indexOf('markRefunded'));
    });

    it('a refund that names a quantity takes only that many, oldest first', async () => {
        const t = build({ quantity: 1, amount: '1000.00', units: units({ claimId: 'c1' }, { claimId: 'c2' }), returned: true,
            reserve: { ok: true, orderLineId: LINE, lineRefunded: '1000.00', lineFullyRefunded: false, orderRefunded: '1000.00', orderFullyRefunded: false } });
        await t.run();
        expect(t.claims.revokeClaim).toHaveBeenCalledTimes(1);
        expect(t.orders.markRefunded).toHaveBeenCalledWith(expect.objectContaining({ releaseSkuIds: ['sku-1'] }));
    });

    it('units already let go by an earlier refund are not touched again', async () => {
        const t = build({ quantity: 1, amount: '1000.00', units: units({ released: true }, {}), returned: true,
            reserve: { ok: true, orderLineId: LINE, lineRefunded: '2000.00', lineFullyRefunded: true, orderRefunded: '2000.00', orderFullyRefunded: false } });
        await t.run();
        expect(t.orders.markRefunded).toHaveBeenCalledWith(expect.objectContaining({ releaseSkuIds: ['sku-2'] }));
    });

    it('a goodwill refund of part of the price (nothing returned, line not cleared) takes no unit and no claim', async () => {
        const t = build({ amount: '300.00', returned: false,
            reserve: { ok: true, orderLineId: LINE, lineRefunded: '300.00', lineFullyRefunded: false, orderRefunded: '300.00', orderFullyRefunded: false } });
        await t.run();
        expect(t.claims.revokeClaim).not.toHaveBeenCalled();
        expect(t.orders.markRefunded).toHaveBeenCalledWith(expect.objectContaining({ releaseSkuIds: [] }));
        expect(t.orders.reserveRefund).toHaveBeenCalled();
    });

    it('a confirmed return of a partly refunded line still takes the units back', async () => {
        const t = build({ amount: '300.00', returned: true,
            reserve: { ok: true, orderLineId: LINE, lineRefunded: '300.00', lineFullyRefunded: false, orderRefunded: '300.00', orderFullyRefunded: false } });
        await t.run();
        expect(t.claims.revokeClaim).toHaveBeenCalledTimes(2);
    });

    it('if a claim cannot be revoked, no unit is released to stock', async () => {
        const t = build({ revokeFails: true, returned: true });
        await t.run();
        expect(t.orders.markRefunded).toHaveBeenCalledWith(expect.objectContaining({ unitReturned: false }));
    });

    it('records that a claim was revoked on the refund', async () => {
        const t = build({ revoked: true, returned: true, units: units({ claimId: 'c1' }) });
        await t.run();
        expect(t.refunds.transition).toHaveBeenCalledWith(expect.objectContaining({
            from: 'PROCESSED', data: expect.objectContaining({ claimRevokedAt: expect.any(Date) }),
        }));
    });
});

describe('process: the order, the books and the royalty', () => {
    it('books this refund in the ledger for its own amount', async () => {
        const t = build({ amount: '300.00',
            reserve: { ok: true, orderLineId: LINE, lineRefunded: '300.00', lineFullyRefunded: false, orderRefunded: '300.00', orderFullyRefunded: false } });
        await t.run();
        expect(t.finance.postRefund).toHaveBeenCalledWith(expect.objectContaining({ refundRequestId: 'r1', amount: '300.00' }));
    });

    it('while the order is only partly refunded, reverses the royalty of the units taken back and no others', async () => {
        const t = build();
        await t.run();
        expect(t.royalties.reverseForOrder).toHaveBeenCalledTimes(1);
        expect(t.royalties.reverseForOrder).toHaveBeenCalledWith(expect.objectContaining({
            orderId: 'o1', skuIds: ['sku-1', 'sku-2'], reasonCode: 'REFUND_REVERSAL',
            // By unit row too: packing can swap the sku on a unit after the royalty accrued at the sale.
            orderLineUnitIds: ['u1', 'u2'],
        }));
    });

    it('a goodwill refund of part of the price takes back no unit, so it leaves the royalty alone', async () => {
        const t = build({
            amount: '300.00',
            reserve: { ok: true, orderLineId: LINE, lineRefunded: '300.00', lineFullyRefunded: false, orderRefunded: '300.00', orderFullyRefunded: false },
        });
        await t.run();
        expect(t.royalties.reverseForOrder).not.toHaveBeenCalled();
    });

    it('reverses the royalty once the order has been refunded in full', async () => {
        const t = build({ reserve: { ok: true, orderLineId: LINE, lineRefunded: '2000.00', lineFullyRefunded: true, orderRefunded: '6000.00', orderFullyRefunded: true } });
        await t.run();
        expect(t.royalties.reverseForOrder).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'o1', reasonCode: 'REFUND_REVERSAL' }));
        // The whole order: no unit filter.
        expect((t.royalties.reverseForOrder.mock.calls[0] as unknown as [Record<string, unknown>])[0]).not.toHaveProperty('skuIds');
    });

    it('audits and announces the line, the units taken back and where the order stands', async () => {
        const t = build({ returned: true, units: units({}, {}) });
        await t.run();
        expect(t.audit.record).toHaveBeenCalledWith(expect.objectContaining({
            afterState: expect.objectContaining({
                orderLineId: LINE, unitsTakenBack: 2, lineRefunded: '2000.00', orderRefunded: '2000.00', orderFullyRefunded: false,
            }),
        }));
        expect(t.eventBus.publish).toHaveBeenCalledWith(PAYMENT_EVENTS.REFUND_PROCESSED, expect.objectContaining({
            orderLineId: LINE, orderFullyRefunded: false,
        }));
    });
});

describe('process: an order with no line rows is refunded as a whole, as before', () => {
    it('does not claim balances, and refunds and reverses the royalty as it always did', async () => {
        const t = build({ withoutLines: true, returned: true });
        // The order has a single unit recorded on the order itself.
        (t.orders.findOrderSummary as jest.Mock).mockResolvedValueOnce({
            orderId: 'o1', buyerId: 'buyer-1', status: 'DELIVERED', organizationId: null, skuId: 'sku-9', claimId: 'c9',
            amount: '2000.00', refundedAmount: '0.00', lineCount: 0, currency: 'INR', gateway: 'STRIPE', lines: [],
        } as never);
        await t.run();

        expect(t.orders.reserveRefund).not.toHaveBeenCalled();
        expect(t.claims.revokeClaim).toHaveBeenCalledWith(expect.objectContaining({ skuId: 'sku-9', claimId: 'c9' }));
        const call = (t.orders.markRefunded.mock.calls[0] as unknown as [Record<string, unknown>])[0];
        expect(call).not.toHaveProperty('orderLineId');
        expect(call).not.toHaveProperty('releaseSkuIds');
        expect(t.royalties.reverseForOrder).toHaveBeenCalled();
    });
});
