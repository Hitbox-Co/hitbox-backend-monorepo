import { describe, expect, it, jest } from '@jest/globals';
import { OrderFulfilmentRepository } from '../src/repository/order-fulfilment.repository';

/**
 * The packing transaction, with a faked Prisma: what it writes, in what order,
 * and when it refuses. It cannot prove the row locks (that needs real Postgres),
 * only the logic around them.
 */

function build(opts: {
    free?: boolean;
    reservationMoved?: number;
    unitFollowed?: number;
    unitStamped?: number;
    liveReservationIds?: string[];
    openUnits?: number;
    orderUpdated?: number;
    orderStillThere?: number;
    holdsOnTarget?: number;
} = {}) {
    const log: string[] = [];
    const orderUpdateMany = jest.fn(async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        log.push(args.data.unitAssignedAt ? 'order:complete' : 'order:mirror');
        return { count: args.data.unitAssignedAt ? (opts.orderUpdated ?? 1) : 1 };
    });
    const tx = {
        $queryRaw: jest.fn(async () => { log.push('lock'); return []; }),
        $executeRaw: jest.fn(async () => 0),
        sku: { findFirst: jest.fn(async () => (opts.free === false ? null : { id: 'sku-to' })) },
        inventoryReservation: {
            updateMany: jest.fn(async () => { log.push('reservation:move'); return { count: opts.reservationMoved ?? 1 }; }),
            findMany: jest.fn(async () => (opts.liveReservationIds ?? ['res-1']).map((id) => ({ id }))),
            count: jest.fn(async () => opts.holdsOnTarget ?? 1),
        },
        orderLineUnit: {
            updateMany: jest.fn(async (args: { data: Record<string, unknown> }) => {
                if (args.data.skuId) { log.push('unit:follow'); return { count: opts.unitFollowed ?? 1 }; }
                log.push('unit:stamp');
                return { count: opts.unitStamped ?? 1 };
            }),
            count: jest.fn(async () => opts.openUnits ?? 0),
        },
        order: {
            updateMany: orderUpdateMany,
            count: jest.fn(async () => opts.orderStillThere ?? 1),
        },
        orderStatusHistory: { create: jest.fn(async () => { log.push('history'); return {}; }) },
    };
    const prisma = { $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) };
    const repo = new OrderFulfilmentRepository(prisma as never);
    return { repo, tx, log, orderUpdateMany };
}

const INPUT = {
    orderId: 'o1', unitId: 'u1', reservationId: 'res-1', fromSkuId: 'sku-from', toSkuId: 'sku-to',
    expectedStatus: 'PAID', actorId: 'packer', now: new Date('2026-12-04T10:00:00Z'),
};

describe('OrderFulfilmentRepository.assign', () => {
    it('moves the hold, the unit and the order mirror to the scanned item, then completes the order', async () => {
        const { repo, log } = build();
        const result = await repo.assign(INPUT);

        expect(result).toEqual({ statusChanged: true, allAssigned: true });
        expect(log).toEqual([
            'lock', 'reservation:move', 'unit:follow', 'order:mirror', 'unit:stamp', 'order:complete', 'history',
        ]);
    });

    it('the order mirror follows only the unit it mirrors (guarded on the old sku)', async () => {
        const { repo, orderUpdateMany } = build();
        await repo.assign(INPUT);
        expect(orderUpdateMany.mock.calls[0]![0]).toMatchObject({
            where: { id: 'o1', skuId: 'sku-from' },
            data: { skuId: 'sku-to' },
        });
    });

    it('with units still waiting it stamps this one and leaves the order PAID', async () => {
        const { repo, log, tx } = build({ openUnits: 2 });
        const result = await repo.assign(INPUT);

        expect(result).toEqual({ statusChanged: false, allAssigned: false });
        expect(log).not.toContain('order:complete');
        expect(log).not.toContain('history');
        // Only units whose hold is live are counted as left to scan.
        expect(tx.orderLineUnit.count).toHaveBeenCalledWith({
            where: { orderLine: { orderId: 'o1' }, reservationId: { in: ['res-1'] }, unitAssignedAt: null },
        });
        // ...and the order is still checked to be in the state it was read in.
        expect(tx.order.count).toHaveBeenCalledWith({ where: { id: 'o1', status: 'PAID' } });
    });

    it('a replacement on a PROCESSING order keeps its status and records no transition', async () => {
        const { repo, log } = build();
        const result = await repo.assign({ ...INPUT, expectedStatus: 'PROCESSING' });
        expect(result).toEqual({ statusChanged: false, allAssigned: true });
        expect(log).not.toContain('history');
    });

    it('scanning the placeholder itself needs no lock and no move', async () => {
        const { repo, log } = build();
        await repo.assign({ ...INPUT, toSkuId: 'sku-from' });
        expect(log).toEqual(['unit:stamp', 'order:complete', 'history']);
    });

    it('refuses an item that is sold or held, before touching anything', async () => {
        const { repo, log } = build({ free: false });
        await expect(repo.assign(INPUT)).rejects.toMatchObject({ code: 'ORDERS_UNIT_UNAVAILABLE' });
        expect(log).toEqual(['lock']);
    });

    it.each([
        ['the hold moved under us', { reservationMoved: 0 }],
        ['the unit moved under us', { unitFollowed: 0 }],
        ['the unit is not the scanned one any more', { unitStamped: 0 }],
        ['the order changed status', { orderUpdated: 0 }],
        ['another packer got there first (two holds on the item)', { holdsOnTarget: 2 }],
        ['an incomplete order changed status', { openUnits: 1, orderStillThere: 0 }],
    ])('rolls back when %s', async (_label, over) => {
        const { repo } = build(over);
        await expect(repo.assign(INPUT)).rejects.toMatchObject({ code: 'ORDERS_ASSIGN_CONFLICT' });
    });
});
