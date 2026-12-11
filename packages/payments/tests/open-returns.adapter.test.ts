import { describe, expect, it, jest } from '@jest/globals';
import { OpenReturnsAdapter } from '../src/domain/open-returns.adapter';

/**
 * Finance holds a sale's royalty back while a return on it is in flight. The
 * answer is per unit, so one line's return does not hold the order's other lines.
 */
describe('OpenReturnsAdapter', () => {
    const orders = {
        findLineUnits: jest.fn(async (input: { orderId: string; orderLineId: string | null }) =>
            input.orderLineId === 'line-gone'
                ? null
                : {
                    orderLineId: input.orderLineId!, quantity: 2, lineTotal: '0.00', refundedAmount: '0.00',
                    units: [
                        { unitId: `${input.orderLineId}-u1`, skuId: 's1', claimId: null, released: false },
                        { unitId: `${input.orderLineId}-u2`, skuId: 's2', claimId: null, released: false },
                    ],
                }),
    };

    it('holds the units of the line under return, and the whole order for a return with no line', async () => {
        const refunds = {
            findOpenForOrders: jest.fn(async () => [
                { orderId: 'o1', orderLineId: 'line-a' },
                { orderId: 'o2', orderLineId: null },
                { orderId: 'o3', orderLineId: 'line-gone' },
            ]),
        };
        const adapter = new OpenReturnsAdapter(refunds as never, orders as never);

        const held = await adapter.heldUnits(['o1', 'o2', 'o3', 'o1']);

        expect(refunds.findOpenForOrders).toHaveBeenCalledWith(['o1', 'o2', 'o3']);
        expect(held.unitIds.sort()).toEqual(['line-a-u1', 'line-a-u2']);
        expect(held.orderIds.sort()).toEqual(['o2', 'o3']);
    });

    it('holds nothing when no return is open', async () => {
        const adapter = new OpenReturnsAdapter({ findOpenForOrders: jest.fn(async () => []) } as never, orders as never);
        expect(await adapter.heldUnits(['o1'])).toEqual({ orderIds: [], unitIds: [] });
    });
});
