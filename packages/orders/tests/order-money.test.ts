import { buildMoneySummary } from '../src/domain/order-money';

/** docs/orders/order-payments-and-refunds-api.md §3 — the money summary. */

const base = {
    orderStatus: 'DELIVERED',
    orderAmount: '2499.00',
    currency: 'INR',
    payments: [{ status: 'SUCCEEDED', amount: '2499.00' }],
    refunds: [] as { id: string; status: string; amount: string | null }[],
    callerCanRefund: true,
};

describe('buildMoneySummary', () => {
    it('a paid, delivered order with no refunds is fully refundable', () => {
        expect(buildMoneySummary(base)).toEqual({
            currency: 'INR',
            charged: '2499.00',
            paid: '2499.00',
            refunded: '0.00',
            refundFailed: '0.00',
            refundInProgress: '0.00',
            refundable: '2499.00',
            canRequestRefund: true,
            refundBlockedReason: null,
            openRefundId: null,
            returnWindowEndsAt: null,
            returnWindowOpen: true,
            lines: [],
        });
    });

    it('only SUCCEEDED payments count as paid', () => {
        const s = buildMoneySummary({
            ...base,
            payments: [{ status: 'FAILED', amount: '2499.00' }, { status: 'SUCCEEDED', amount: '2499.00' }],
        });
        expect(s.paid).toBe('2499.00');
    });

    it('only PROCESSED refunds reduce what is refundable', () => {
        const s = buildMoneySummary({
            ...base,
            refunds: [
                { id: 'r1', status: 'PROCESSED', amount: '500.00' },
                { id: 'r2', status: 'REJECTED', amount: '1999.00' },
            ],
        });
        expect(s).toMatchObject({ refunded: '500.00', refundable: '1999.00', canRequestRefund: true });
    });

    it('an open refund blocks a second one and is linked', () => {
        const s = buildMoneySummary({ ...base, refunds: [{ id: 'r1', status: 'AWAITING_RETURN', amount: '2499.00' }] });
        expect(s).toMatchObject({
            canRequestRefund: false,
            refundBlockedReason: 'REFUND_IN_PROGRESS',
            refundInProgress: '2499.00',
            openRefundId: 'r1',
        });
    });

    it('a fully refunded order cannot be refunded again', () => {
        const s = buildMoneySummary({
            ...base,
            orderStatus: 'DELIVERED',
            refunds: [{ id: 'r1', status: 'PROCESSED', amount: '2499.00' }],
        });
        expect(s).toMatchObject({ refundable: '0.00', canRequestRefund: false, refundBlockedReason: 'FULLY_REFUNDED' });
    });

    it.each(['PENDING_PAYMENT', 'CANCELLED', 'REFUNDED'])('a %s order is not refundable', (orderStatus) => {
        expect(buildMoneySummary({ ...base, orderStatus }).refundBlockedReason).toBe('ORDER_NOT_REFUNDABLE');
    });

    it('a caller without the refund grant sees the numbers but no button', () => {
        const s = buildMoneySummary({ ...base, callerCanRefund: false });
        expect(s).toMatchObject({ refundable: '2499.00', canRequestRefund: false, refundBlockedReason: 'NO_PERMISSION' });
    });

    it('refundable never goes below zero', () => {
        const s = buildMoneySummary({ ...base, refunds: [{ id: 'r1', status: 'PROCESSED', amount: '3000.00' }] });
        expect(s.refundable).toBe('0.00');
    });
});

describe('buildMoneySummary — refunds the provider failed', () => {
    it('a PROCESSED refund Stripe then failed is not money given back, and is refundable again', () => {
        const s = buildMoneySummary({
            ...base,
            orderStatus: 'DELIVERED',
            refunds: [{ id: 'r1', status: 'PROCESSED', amount: '2499.00', gatewayStatus: 'FAILED' }],
        });
        // It stays visible in refundFailed, because a person still has to look at it, but
        // the buyer got nothing, so the whole amount can be refunded again.
        expect(s).toMatchObject({ refunded: '0.00', refundFailed: '2499.00', refundable: '2499.00', canRequestRefund: true });
    });

    it('a pending provider refund still counts as refunded', () => {
        const s = buildMoneySummary({
            ...base,
            refunds: [{ id: 'r1', status: 'PROCESSED', amount: '500.00', gatewayStatus: 'PENDING' }],
        });
        expect(s).toMatchObject({ refunded: '500.00', refundFailed: '0.00' });
    });
});

describe('buildMoneySummary — the return window', () => {
    const now = new Date('2026-10-23T12:00:00Z');
    const deliveredDaysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);

    it('ends RETURN_WINDOW_DAYS after delivery and is open until then', () => {
        const s = buildMoneySummary({ ...base, callerIsBuyer: true, deliveredAt: deliveredDaysAgo(3), returnWindowDays: 10, now });
        expect(s.returnWindowEndsAt).toBe('2026-10-30T12:00:00.000Z');
        expect(s.returnWindowOpen).toBe(true);
        expect(s.canRequestRefund).toBe(true);
    });

    it('blocks the buyer once it has closed', () => {
        const s = buildMoneySummary({ ...base, callerIsBuyer: true, deliveredAt: deliveredDaysAgo(10), returnWindowDays: 10, now });
        expect(s).toMatchObject({ returnWindowOpen: false, canRequestRefund: false, refundBlockedReason: 'RETURN_WINDOW_CLOSED' });
    });

    it('leaves staff able to refund (nothing sent back) after it closes', () => {
        const s = buildMoneySummary({ ...base, deliveredAt: deliveredDaysAgo(30), returnWindowDays: 10, now });
        expect(s).toMatchObject({ returnWindowOpen: false, canRequestRefund: true, refundBlockedReason: null });
    });

    it('has not started before delivery', () => {
        const s = buildMoneySummary({ ...base, orderStatus: 'SHIPPED', callerIsBuyer: true, deliveredAt: null, now });
        expect(s).toMatchObject({ returnWindowEndsAt: null, returnWindowOpen: true, canRequestRefund: true });
    });
});

/** Each line has its own balance, its own open refund, and its own answer. */
describe('buildMoneySummary: per line', () => {
    const lines = [
        { id: 'l1', position: 1, lineTotal: '1000.00' },
        { id: 'l2', position: 2, lineTotal: '2000.00' },
        { id: 'l3', position: 3, lineTotal: '3000.00' },
    ];
    const order = { ...base, orderAmount: '6000.00', lines };

    it('lists every line with what is left on it', () => {
        const s = buildMoneySummary(order);
        expect(s.lines.map((l) => [l.lineId, l.charged, l.refunded, l.refundable, l.canRequestRefund])).toEqual([
            ['l1', '1000.00', '0.00', '1000.00', true],
            ['l2', '2000.00', '0.00', '2000.00', true],
            ['l3', '3000.00', '0.00', '3000.00', true],
        ]);
        expect(s).toMatchObject({ refundable: '6000.00', canRequestRefund: true });
    });

    it('a refund of one line reduces that line and the order, and leaves the others alone', () => {
        const s = buildMoneySummary({
            ...order,
            refunds: [{ id: 'r1', status: 'PROCESSED', amount: '400.00', orderLineId: 'l1' }],
        });
        expect(s.lines[0]).toMatchObject({ refunded: '400.00', refundable: '600.00' });
        expect(s.lines[1]).toMatchObject({ refunded: '0.00', refundable: '2000.00' });
        expect(s).toMatchObject({ refunded: '400.00', refundable: '5600.00' });
    });

    it('several refunds against one line add up, and a line refunded in full is closed', () => {
        const s = buildMoneySummary({
            ...order,
            refunds: [
                { id: 'r1', status: 'PROCESSED', amount: '400.00', orderLineId: 'l1' },
                { id: 'r2', status: 'PROCESSED', amount: '600.00', orderLineId: 'l1' },
            ],
        });
        expect(s.lines[0]).toMatchObject({ refunded: '1000.00', refundable: '0.00', canRequestRefund: false, refundBlockedReason: 'FULLY_REFUNDED' });
        // The order can still take refunds on its other lines.
        expect(s.canRequestRefund).toBe(true);
        expect(s.refundBlockedReason).toBeNull();
    });

    it('one refund in flight blocks THAT line only', () => {
        const s = buildMoneySummary({
            ...order,
            refunds: [{ id: 'r-open', status: 'APPROVED', amount: '2000.00', orderLineId: 'l2' }],
        });
        expect(s.lines[1]).toMatchObject({ canRequestRefund: false, refundBlockedReason: 'REFUND_IN_PROGRESS', openRefundId: 'r-open', refundInProgress: '2000.00' });
        expect(s.lines[0]).toMatchObject({ canRequestRefund: true, refundBlockedReason: null });
        expect(s.lines[2]).toMatchObject({ canRequestRefund: true });
        expect(s.canRequestRefund).toBe(true);
        expect(s).toMatchObject({ openRefundId: 'r-open', refundInProgress: '2000.00' });
    });

    it('when every line has a refund open, the order says so', () => {
        const s = buildMoneySummary({
            ...order,
            refunds: lines.map((l) => ({ id: `r-${l.id}`, status: 'REQUESTED', amount: l.lineTotal, orderLineId: l.id })),
        });
        expect(s.canRequestRefund).toBe(false);
        expect(s.refundBlockedReason).toBe('REFUND_IN_PROGRESS');
        expect(s.refundInProgress).toBe('6000.00');
    });

    it('when every line is refunded in full, the order is fully refunded', () => {
        const s = buildMoneySummary({
            ...order,
            refunds: lines.map((l) => ({ id: `r-${l.id}`, status: 'PROCESSED', amount: l.lineTotal, orderLineId: l.id })),
        });
        expect(s.canRequestRefund).toBe(false);
        expect(s.refundBlockedReason).toBe('FULLY_REFUNDED');
        expect(s.refundable).toBe('0.00');
    });

    it('a line can never be offered more than the order has left', () => {
        // Lines say 6000 across the order, but only 5500 of the order is left (an old refund).
        const s = buildMoneySummary({
            ...order,
            orderAmount: '6000.00',
            refunds: [{ id: 'r1', status: 'PROCESSED', amount: '500.00', orderLineId: 'l1' }],
        });
        expect(s.lines[2]!.refundable).toBe('3000.00');
        const tight = buildMoneySummary({
            ...order,
            orderAmount: '3200.00', // the order only has 3200 left in total
            refunds: [],
        });
        expect(tight.lines[2]!.refundable).toBe('3000.00');
        expect(tight.lines[1]!.refundable).toBe('2000.00');
        // ...and capped by the order total when the lines would allow more.
        const capped = buildMoneySummary({ ...order, orderAmount: '2500.00' });
        expect(capped.lines.map((l) => l.refundable)).toEqual(['1000.00', '2000.00', '2500.00']);
    });

    it('a refund the provider failed does not use up its line', () => {
        const s = buildMoneySummary({
            ...order,
            refunds: [{ id: 'r1', status: 'PROCESSED', amount: '1000.00', orderLineId: 'l1', gatewayStatus: 'FAILED' }],
        });
        expect(s.lines[0]).toMatchObject({ refunded: '0.00', refundable: '1000.00', canRequestRefund: true });
        expect(s.refundFailed).toBe('1000.00');
    });

    it('a refund that predates lines (no line recorded) counts against the first line', () => {
        const s = buildMoneySummary({
            ...order,
            refunds: [{ id: 'r1', status: 'APPROVED', amount: '1000.00', orderLineId: null }],
        });
        expect(s.lines[0]).toMatchObject({ canRequestRefund: false, refundBlockedReason: 'REFUND_IN_PROGRESS' });
        expect(s.lines[1]!.canRequestRefund).toBe(true);
    });

    it('what applies to the whole order applies to every line: status, permission and the return window', () => {
        const notRefundable = buildMoneySummary({ ...order, orderStatus: 'PENDING_PAYMENT' });
        expect(notRefundable.lines.every((l) => l.refundBlockedReason === 'ORDER_NOT_REFUNDABLE')).toBe(true);
        expect(notRefundable.refundBlockedReason).toBe('ORDER_NOT_REFUNDABLE');

        const noGrant = buildMoneySummary({ ...order, callerCanRefund: false });
        expect(noGrant.lines.every((l) => l.refundBlockedReason === 'NO_PERMISSION')).toBe(true);

        const now = new Date('2026-10-23T12:00:00Z');
        const closed = buildMoneySummary({
            ...order, callerIsBuyer: true, deliveredAt: new Date(now.getTime() - 20 * 86_400_000), returnWindowDays: 10, now,
        });
        expect(closed.lines.every((l) => l.refundBlockedReason === 'RETURN_WINDOW_CLOSED')).toBe(true);
    });
});
