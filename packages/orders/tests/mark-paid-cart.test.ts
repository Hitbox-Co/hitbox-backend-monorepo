import { describe, expect, it, jest } from '@jest/globals';
import { OrderWriteRepository } from '../src/repository/order-write.repository';

/**
 * Settlement of a (possibly multi-line) order: every unit is committed together
 * or none is, each becomes an OrderLineUnit, and every paid line leaves the
 * buyer's cart in the same transaction.
 */

interface Reservation {
    id: string;
    skuId: string;
    orderLineId: string | null;
    createdAt?: Date;
}

const ONE_LINE = [{ id: 'l1', productId: 'p1', variantId: 'v1' }];
const ONE_UNIT: Reservation[] = [{ id: 'r1', skuId: 's1', orderLineId: 'l1' }];

function build(opts: {
    updatedCount?: number;
    lines?: { id: string; productId: string; variantId: string | null }[];
    reservations?: Reservation[];
    /** skuIds another order already holds (committed or live-held). */
    takenSkus?: string[];
} = {}) {
    const cartDelete = jest.fn(async () => ({ count: 1 }));
    const reservationUpdateMany = jest.fn(async () => ({ count: 1 }));
    const orderUpdateMany = jest.fn(async () => ({ count: opts.updatedCount ?? 1 }));
    const unitCreate = jest.fn(async () => ({}));
    const locked: string[] = [];
    const taken = new Set(opts.takenSkus ?? []);
    let lastLocked = '';

    const tx = {
        $queryRaw: jest.fn(async (_strings: unknown, skuId: string) => {
            lastLocked = skuId;
            locked.push(skuId);
            return [];
        }),
        order: {
            findFirst: jest.fn(async () => ({
                id: 'o1', buyerId: 'u1', productId: 'p1', variantId: 'v1', lines: opts.lines ?? ONE_LINE,
            })),
            // unitTakenByAnotherOrder: another order with this unit allocated.
            count: jest.fn(async () => 0),
            updateMany: orderUpdateMany,
        },
        inventoryReservation: {
            findMany: jest.fn(async () => opts.reservations ?? ONE_UNIT),
            // unitTakenByAnotherOrder: another order's committed or live hold on the unit.
            count: jest.fn(async (args: { where: { skuId: string } }) => (taken.has(args.where.skuId) ? 1 : 0)),
            updateMany: reservationUpdateMany,
        },
        orderLineUnit: { create: unitCreate },
        orderStatusHistory: { create: jest.fn(async () => ({})) },
        cartItem: { deleteMany: cartDelete },
    };
    const prisma = { $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) };
    void lastLocked;
    return { repo: new OrderWriteRepository(prisma as never), cartDelete, reservationUpdateMany, orderUpdateMany, unitCreate, locked };
}

const pay = (repo: OrderWriteRepository) => repo.markPaid({ orderId: 'o1', settledAt: new Date('2026-12-04T10:00:00Z') });

describe('markPaid: single line (unchanged behaviour)', () => {
    it('deletes the matching cart row when the order is paid', async () => {
        const { repo, cartDelete } = build();
        await expect(pay(repo)).resolves.toBe(true);
        expect(cartDelete).toHaveBeenCalledWith({ where: { userId: 'u1', productId: 'p1', variantId: 'v1' } });
    });

    it('leaves the cart alone when the settlement is lost', async () => {
        const { repo, cartDelete } = build({ updatedCount: 0 });
        await expect(pay(repo)).resolves.toBe(false);
        expect(cartDelete).not.toHaveBeenCalled();
    });

    it('records the unit on the order itself and as an OrderLineUnit', async () => {
        const { repo, orderUpdateMany, unitCreate } = build();
        await pay(repo);
        expect(orderUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'PAID', skuId: 's1' }),
        }));
        expect(unitCreate).toHaveBeenCalledWith({
            data: expect.objectContaining({ orderLineId: 'l1', skuId: 's1', reservationId: 'r1' }),
        });
    });
});

describe('markPaid: several lines and units', () => {
    const lines = [
        { id: 'l1', productId: 'p1', variantId: null },
        { id: 'l2', productId: 'p2', variantId: 'v9' },
    ];
    const reservations: Reservation[] = [
        { id: 'r2', skuId: 's2', orderLineId: 'l1' },
        { id: 'r1', skuId: 's1', orderLineId: 'l1' },
        { id: 'r3', skuId: 's3', orderLineId: 'l2' },
    ];

    it('commits every unit together and creates one OrderLineUnit per unit', async () => {
        const { repo, reservationUpdateMany, unitCreate } = build({ lines, reservations });
        await expect(pay(repo)).resolves.toBe(true);

        expect(reservationUpdateMany).toHaveBeenCalledWith({
            where: { id: { in: expect.arrayContaining(['r1', 'r2', 'r3']) } },
            data: { status: 'COMMITTED' },
        });
        expect(unitCreate).toHaveBeenCalledTimes(3);
    });

    it('locks every unit in id order, so two settlements cannot deadlock', async () => {
        const { repo, locked } = build({ lines, reservations });
        await pay(repo);
        expect(locked).toEqual(['s1', 's2', 's3']);
    });

    it('does not set Order.skuId when the order has more than one unit', async () => {
        const { repo, orderUpdateMany } = build({ lines, reservations });
        await pay(repo);
        const data = (orderUpdateMany.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
        expect(data.status).toBe('PAID');
        expect(data).not.toHaveProperty('skuId');
    });

    it('removes every paid line from the cart', async () => {
        const { repo, cartDelete } = build({ lines, reservations });
        await pay(repo);
        expect(cartDelete).toHaveBeenCalledTimes(2);
        expect(cartDelete).toHaveBeenCalledWith({ where: { userId: 'u1', productId: 'p1', variantId: null } });
        expect(cartDelete).toHaveBeenCalledWith({ where: { userId: 'u1', productId: 'p2', variantId: 'v9' } });
    });

    it('commits NOTHING when one unit now belongs to another order: all holds are released instead', async () => {
        const { repo, reservationUpdateMany, orderUpdateMany, unitCreate, cartDelete } = build({
            lines, reservations, takenSkus: ['s2'],
        });
        await expect(pay(repo)).resolves.toBe(false);

        expect(orderUpdateMany).not.toHaveBeenCalled();
        expect(unitCreate).not.toHaveBeenCalled();
        expect(cartDelete).not.toHaveBeenCalled();
        // The only update is releasing this order's own HELD holds.
        expect(reservationUpdateMany).toHaveBeenCalledTimes(1);
        expect(reservationUpdateMany).toHaveBeenCalledWith({
            where: { orderId: 'o1', status: 'HELD' },
            data: { status: 'RELEASED' },
        });
    });

    it('an order with no reservations cannot be settled', async () => {
        const { repo, orderUpdateMany } = build({ reservations: [] });
        await expect(pay(repo)).resolves.toBe(false);
        expect(orderUpdateMany).not.toHaveBeenCalled();
    });

    it('a hold that predates order lines still commits, with no OrderLineUnit', async () => {
        const { repo, unitCreate } = build({ reservations: [{ id: 'r1', skuId: 's1', orderLineId: null }], lines: [] });
        await expect(pay(repo)).resolves.toBe(true);
        expect(unitCreate).not.toHaveBeenCalled();
    });
});
