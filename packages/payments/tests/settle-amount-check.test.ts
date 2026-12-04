import { describe, expect, it, jest } from '@jest/globals';
import { PAYMENT_EVENTS, STRIPE_EVENT_MAP } from '../src/constants/payments.constant';
import { PaymentService } from '../src/service/payment.service';

/**
 * One PaymentIntent pays the whole order, so settlement must refuse to mark it
 * paid unless the provider took exactly what the order costs.
 */

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;

function build(orderAmount = '450.50') {
    const publish = jest.fn(async () => undefined);
    const markPaid = jest.fn(async () => true);
    const transition = jest.fn(async () => 1);
    const postSaleRevenue = jest.fn(async () => undefined);
    const record = jest.fn(async () => undefined);
    const service = new PaymentService({
        payments: { transition } as never,
        orders: { markPaid, findOrderSummary: jest.fn(async () => ({ amount: orderAmount })) } as never,
        finance: { postSaleRevenue } as never,
        eventBus: { publish } as never,
        audit: { record } as never,
        logger: silentLogger,
    });
    const transaction = {
        id: 't1', orderId: 'o1', status: 'PENDING', currency: 'INR',
        amount: { toFixed: () => '450.50' },
    } as never;
    return { service, transaction, markPaid, transition, postSaleRevenue, publish, record };
}

const settle = (b: ReturnType<typeof build>, extra: Record<string, unknown> = {}) =>
    b.service.settle({
        transaction: b.transaction, gatewayRef: 'pi_1', settledAt: new Date('2026-12-04T10:00:00Z'),
        correlationId: 'c1', ...extra,
    });

describe('PaymentService.settle: the amount must match', () => {
    it('settles when the provider took exactly the order total (minor units, same currency)', async () => {
        const b = build();
        await settle(b, { amountMinor: 45050, currency: 'inr' });
        expect(b.markPaid).toHaveBeenCalledTimes(1);
        expect(b.postSaleRevenue).toHaveBeenCalledTimes(1);
        expect(b.publish).toHaveBeenCalledWith(PAYMENT_EVENTS.ORDER_SETTLED, { orderId: 'o1' });
    });

    it.each([
        ['the provider took less', 45049],
        ['the provider took more', 45051],
    ])('parks the payment for review when %s: nothing is committed, posted or announced', async (_name, amountMinor) => {
        const b = build();
        await settle(b, { amountMinor, currency: 'inr' });

        expect(b.markPaid).not.toHaveBeenCalled();
        expect(b.postSaleRevenue).not.toHaveBeenCalled();
        expect(b.publish).not.toHaveBeenCalled();
        expect(b.transition).toHaveBeenCalledWith(expect.objectContaining({
            from: 'SUCCEEDED',
            data: expect.objectContaining({ needsReview: true, failureReason: expect.stringContaining(String(amountMinor)) }),
        }));
        expect(b.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'FAILURE' }));
    });

    it('parks it when the provider charged in a different currency', async () => {
        const b = build();
        await settle(b, { amountMinor: 45050, currency: 'usd' });
        expect(b.markPaid).not.toHaveBeenCalled();
        expect(b.transition).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ needsReview: true, failureReason: expect.stringContaining('USD') }),
        }));
    });

    it('parks it when the order total changed since this payment was created', async () => {
        const b = build('500.00');
        await settle(b, { amountMinor: 45050, currency: 'inr' });
        expect(b.markPaid).not.toHaveBeenCalled();
        expect(b.transition).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ needsReview: true }),
        }));
    });

    it('skips the provider-amount check when the event carries no amount', async () => {
        const b = build();
        await settle(b);
        expect(b.markPaid).toHaveBeenCalledTimes(1);
    });

    it('a redelivered webhook still stops at the guard before any of this runs', async () => {
        const b = build();
        b.transition.mockResolvedValueOnce(0);
        await expect(settle(b, { amountMinor: 1 })).resolves.toEqual({ settled: false });
        expect(b.markPaid).not.toHaveBeenCalled();
    });
});

describe('Stripe event map', () => {
    it('treats a cancelled PaymentIntent like a failed one', () => {
        expect(STRIPE_EVENT_MAP['payment_intent.canceled']).toBe('PAYMENT_FAILED');
    });
});
