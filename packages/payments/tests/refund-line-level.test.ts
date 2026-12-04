import { describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@hitbox/database';
import { PAYMENTS_ERROR_CODES } from '../src/constants/payments.constant';
import { requestRefundSchema } from '../src/dto/payments.dto';
import { RefundService } from '../src/service/refund.service';

/**
 * Refunds are against ONE order line. An order with three lines can have several
 * refunds, each against its own line, each within that line's balance and the
 * order's. Every collaborator is faked.
 */

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;
const dec = (v: string) => new Prisma.Decimal(v);
const BUYER = 'buyer-1';
const ORDER = '11111111-1111-4111-8111-111111111111';
const L1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'; // poster x2, 2300.00 (2000 + 300 shipping)... see below
const L2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const L3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const NOW = new Date('2026-12-04T12:00:00Z');

const buyerAccess = { userId: BUYER, scope: 'OWN', organizationIds: [], canManage: false, canConfigure: false, canRefund: false } as never;
const staffAccess = { userId: 'staff-1', scope: 'GLOBAL', organizationIds: null, canManage: true, canConfigure: false, canRefund: true } as never;

/** A three-line order, charged 6000.00: 1000.00 + 2000.00 + 3000.00. */
function summary(over: Record<string, unknown> = {}) {
    return {
        orderId: ORDER, buyerId: BUYER, status: 'DELIVERED', organizationId: null, skuId: null, claimId: null,
        amount: '6000.00', refundedAmount: '0.00', lineCount: 3, currency: 'INR', gateway: 'STRIPE',
        deliveredAt: new Date('2026-12-03T00:00:00Z'),
        lines: [
            { id: L1, position: 1, quantity: 1, lineTotal: '1000.00', refundedAmount: '0.00' },
            { id: L2, position: 2, quantity: 2, lineTotal: '2000.00', refundedAmount: '0.00' },
            { id: L3, position: 3, quantity: 1, lineTotal: '3000.00', refundedAmount: '0.00' },
        ],
        ...over,
    };
}

function build(opts: { order?: Record<string, unknown>; open?: unknown } = {}) {
    const order = summary(opts.order);
    const refunds = {
        findOpenForLine: jest.fn(async () => opts.open ?? null),
        findAttachedAssetIds: jest.fn(async () => []),
        create: jest.fn(async (data: Record<string, unknown>) => ({
            ...data, physicalReturnConfirmedAt: null, nfcTagCondition: null, approvedById: null, approvedAt: null,
            rejectionReason: null, gatewayRefundId: null, gatewayStatus: null, gatewayFailureReason: null,
            gatewayStatusAt: null, processedAt: null, claimRevokedAt: null, resaleBlockedUntil: null,
            _count: { evidence: 0 },
        })),
        findEvidence: jest.fn(async () => []),
    };
    const service = new RefundService({
        refunds: refunds as never,
        payments: {} as never,
        gatewayConfigs: {} as never,
        orders: { findOrderSummary: jest.fn(async () => order) } as never,
        finance: {} as never,
        royalties: {} as never,
        claims: {} as never,
        returnWindowDays: 10,
        now: () => NOW,
        eventBus: { publish: jest.fn(async () => undefined) } as never,
        audit: { record: jest.fn(async () => undefined) } as never,
        logger: silentLogger,
    });
    return { service, refunds };
}

const request = (service: RefundService, body: Record<string, unknown>, access = staffAccess) =>
    service.request(
        { orderId: ORDER, reasonCode: 'BUYER_CHANGED_MIND', reason: 'Changed my mind about it', physicalReturnRequired: false, evidenceAssetIds: [], ...body } as never,
        (access as { userId: string }).userId,
        access,
    );

describe('requesting a refund: which line', () => {
    it('refunds the named line, in full by default, and records the line on the request', async () => {
        const { service, refunds } = build();
        const view = await request(service, { orderLineId: L2 });

        expect(refunds.create).toHaveBeenCalledWith(
            expect.objectContaining({ orderId: ORDER, orderLineId: L2, quantity: null }),
            expect.anything(),
        );
        expect(view).toMatchObject({ orderLineId: L2, amount: '2000.00' }); // that line's balance, not the order's 6000
    });

    it('an order with several lines needs one named', async () => {
        const { service, refunds } = build();
        await expect(request(service, {})).rejects.toMatchObject({
            statusCode: 400, code: PAYMENTS_ERROR_CODES.ORDER_LINE_REQUIRED,
            details: { lines: [expect.objectContaining({ id: L1 }), expect.objectContaining({ id: L2 }), expect.objectContaining({ id: L3 })] },
        });
        expect(refunds.create).not.toHaveBeenCalled();
    });

    it('a line that is not on the order is a 404', async () => {
        const { service } = build();
        await expect(request(service, { orderLineId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })).rejects.toMatchObject({
            statusCode: 404, code: PAYMENTS_ERROR_CODES.ORDER_LINE_NOT_FOUND,
        });
    });

    it('an order with a single line needs none named (older app builds keep working)', async () => {
        const { service } = build({
            order: { lineCount: 1, amount: '1000.00', lines: [{ id: L1, position: 1, quantity: 1, lineTotal: '1000.00', refundedAmount: '0.00' }] },
        });
        await expect(request(service, {})).resolves.toMatchObject({ orderLineId: L1, amount: '1000.00' });
    });

    it('an order with no line rows is refunded as a whole, as before', async () => {
        const { service, refunds } = build({ order: { lines: [], lineCount: 0 } });
        await expect(request(service, {})).resolves.toMatchObject({ amount: '6000.00', orderLineId: null });
        expect(refunds.create).toHaveBeenCalledWith(expect.objectContaining({ orderLineId: null }), expect.anything());
    });
});

describe('requesting a refund: how much', () => {
    it('allows a partial refund of a line', async () => {
        const { service } = build();
        await expect(request(service, { orderLineId: L3, amount: '500.00' })).resolves.toMatchObject({ amount: '500.00', orderLineId: L3 });
    });

    it('refuses more than the line was charged, with the numbers', async () => {
        const { service, refunds } = build();
        await expect(request(service, { orderLineId: L1, amount: '1000.01' })).rejects.toMatchObject({
            statusCode: 400, code: PAYMENTS_ERROR_CODES.AMOUNT_EXCEEDS_CAPTURE,
            details: { orderLineId: L1, charged: '1000.00', alreadyRefunded: '0.00', refundable: '1000.00', requested: '1000.01' },
        });
        expect(refunds.create).not.toHaveBeenCalled();
    });

    it('measures against what is left on the line after earlier refunds, so several refunds can add up to the line and no further', async () => {
        const lines = [
            { id: L1, position: 1, quantity: 1, lineTotal: '1000.00', refundedAmount: '400.00' },
            { id: L2, position: 2, quantity: 2, lineTotal: '2000.00', refundedAmount: '0.00' },
            { id: L3, position: 3, quantity: 1, lineTotal: '3000.00', refundedAmount: '0.00' },
        ];
        const { service } = build({ order: { lines, refundedAmount: '400.00' } });
        await expect(request(service, { orderLineId: L1, amount: '600.00' })).resolves.toMatchObject({ amount: '600.00' });
        await expect(request(service, { orderLineId: L1, amount: '600.01' })).rejects.toMatchObject({
            code: PAYMENTS_ERROR_CODES.AMOUNT_EXCEEDS_CAPTURE, details: expect.objectContaining({ refundable: '600.00', alreadyRefunded: '400.00' }),
        });
        // With no amount it defaults to exactly what is left.
        await expect(request(service, { orderLineId: L1 })).resolves.toMatchObject({ amount: '600.00' });
    });

    it('a line already refunded in full has nothing left to refund', async () => {
        const lines = [
            { id: L1, position: 1, quantity: 1, lineTotal: '1000.00', refundedAmount: '1000.00' },
            { id: L2, position: 2, quantity: 2, lineTotal: '2000.00', refundedAmount: '0.00' },
        ];
        const { service } = build({ order: { lines, amount: '3000.00', refundedAmount: '1000.00' } });
        await expect(request(service, { orderLineId: L1 })).rejects.toMatchObject({ code: PAYMENTS_ERROR_CODES.REFUND_AMOUNT_INVALID });
        // ...while the other line is untouched by it.
        await expect(request(service, { orderLineId: L2 })).resolves.toMatchObject({ amount: '2000.00' });
    });

    it('is also capped by what is left on the whole order, never more than was captured', async () => {
        // The lines add up to more than the order has left (the aggregate says 5500 already refunded).
        const { service } = build({ order: { refundedAmount: '5500.00' } });
        await expect(request(service, { orderLineId: L3, amount: '600.00' })).rejects.toMatchObject({
            code: PAYMENTS_ERROR_CODES.AMOUNT_EXCEEDS_CAPTURE, details: expect.objectContaining({ refundable: '500.00' }),
        });
        await expect(request(service, { orderLineId: L3 })).resolves.toMatchObject({ amount: '500.00' });
    });

    it('refuses a zero amount', async () => {
        const { service } = build();
        await expect(request(service, { orderLineId: L1, amount: '0.00' })).rejects.toMatchObject({ code: PAYMENTS_ERROR_CODES.REFUND_AMOUNT_INVALID });
    });
});

describe('requesting a refund: units', () => {
    it('records how many units come back', async () => {
        const { service, refunds } = build();
        await request(service, { orderLineId: L2, quantity: 1, amount: '1000.00' });
        expect(refunds.create).toHaveBeenCalledWith(expect.objectContaining({ orderLineId: L2, quantity: 1 }), expect.anything());
    });

    it('cannot return more units than the line has', async () => {
        const { service } = build();
        await expect(request(service, { orderLineId: L1, quantity: 2 })).rejects.toMatchObject({
            statusCode: 400, code: PAYMENTS_ERROR_CODES.REFUND_QUANTITY_INVALID, details: { units: 1, requested: 2 },
        });
    });
});

describe('requesting a refund: one at a time, per line', () => {
    it('a line with a refund in flight cannot take another', async () => {
        const { service, refunds } = build({ open: { id: 'r-open', status: 'APPROVED' } });
        await expect(request(service, { orderLineId: L1 })).rejects.toMatchObject({
            statusCode: 409, code: PAYMENTS_ERROR_CODES.INVALID_TRANSITION, details: { refundRequestId: 'r-open' },
        });
        expect(refunds.findOpenForLine).toHaveBeenCalledWith(ORDER, L1);
        expect(refunds.create).not.toHaveBeenCalled();
    });

    it('another line of the same order is not blocked by it (the check is per line)', async () => {
        const { service, refunds } = build();
        await request(service, { orderLineId: L2 });
        await request(service, { orderLineId: L3 });
        expect(refunds.findOpenForLine).toHaveBeenNthCalledWith(1, ORDER, L2);
        expect(refunds.findOpenForLine).toHaveBeenNthCalledWith(2, ORDER, L3);
    });

    it('a single-line order checks its only line', async () => {
        const { service, refunds } = build({
            order: { lineCount: 1, amount: '1000.00', lines: [{ id: L1, position: 1, quantity: 1, lineTotal: '1000.00', refundedAmount: '0.00' }] },
        });
        await request(service, {});
        expect(refunds.findOpenForLine).toHaveBeenCalledWith(ORDER, L1);
    });
});

describe('who may ask', () => {
    it('a buyer may refund a line of their own order', async () => {
        const { service } = build();
        await expect(request(service, { orderLineId: L1, physicalReturnRequired: false }, buyerAccess)).resolves.toMatchObject({ orderLineId: L1 });
    });

    it("someone else's order needs the refund grant", async () => {
        const { service } = build({ order: { buyerId: 'someone-else' } });
        await expect(request(service, { orderLineId: L1 }, buyerAccess)).rejects.toMatchObject({ statusCode: 403 });
    });
});

describe('request validation', () => {
    const base = { orderId: ORDER, reasonCode: 'OTHER', reason: 'Not what I expected', physicalReturnRequired: false };

    it('accepts a line and a quantity, both optional', () => {
        expect(requestRefundSchema.safeParse(base).success).toBe(true);
        expect(requestRefundSchema.safeParse({ ...base, orderLineId: L1, quantity: 2 }).success).toBe(true);
    });

    it('refuses a bad line id and a quantity outside 1 to 5', () => {
        expect(requestRefundSchema.safeParse({ ...base, orderLineId: 'nope' }).success).toBe(false);
        expect(requestRefundSchema.safeParse({ ...base, quantity: 0 }).success).toBe(false);
        expect(requestRefundSchema.safeParse({ ...base, quantity: 6 }).success).toBe(false);
    });
});
