import { describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@hitbox/database';
import { OrderWriteRepository } from '../src/repository/order-write.repository';
import { OrderRevenueAdapter } from '../src/domain/order-ledger.adapter';

/**
 * Royalty accrues at the sale, per unit sold, whether or not the unit is ever
 * claimed. Orders answers "which units did this settled order sell, and for
 * what" — leaving out units already taken back on a refund.
 */
const D = (v: string) => new Prisma.Decimal(v);
const PAID_AT = new Date('2026-06-01T10:00:00Z');

function unitRow(id: string, reservationId: string | null) {
    return {
        id,
        skuId: `sku-${id}`,
        reservationId,
        orderLine: {
            productId: 'drop-1', variantId: null, unitPrice: D('100.00'), subtotal: D('200.00'), quantity: 2, snapshot: null,
            order: { id: 'o1', buyerId: 'b', status: 'PAID', organizationId: 'org', marketId: 'm-us', currency: 'USD', paidAt: PAID_AT, placedAt: new Date('2026-05-31') },
            drop: { collectionId: null, artistId: 'artist-1', dropPrices: [{ marketId: 'm-us', variantId: null, costOfGoods: D('25.00') }] },
        },
    };
}

function build(units: ReturnType<typeof unitRow>[], released: string[] = []) {
    const prisma = {
        orderLineUnit: { findMany: jest.fn(async () => units) },
        inventoryReservation: { findMany: jest.fn(async () => released.map((id) => ({ id }))) },
        order: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null), findMany: jest.fn(async () => [{ id: 'o1' }]) },
    };
    const repo = new OrderWriteRepository(prisma as never);
    return { adapter: new OrderRevenueAdapter(repo), prisma };
}

describe('units sold, for royalty at the sale', () => {
    it('returns every unit of a settled order, claimed or not, priced per unit, with the sale time', async () => {
        const { adapter, prisma } = build([unitRow('u1', 'r1'), unitRow('u2', 'r2')]);
        const units = await adapter.findAccruableUnitsForOrder('o1');
        expect(units).toHaveLength(2);
        expect(units[0]).toMatchObject({
            orderId: 'o1', orderLineUnitId: 'u1', skuId: 'sku-u1', saleAt: PAID_AT,
            grossRevenue: '100.00', costOfGoods: '25.00', artistId: 'artist-1', quantity: 1,
        });
        // Nothing about a claim is asked for: only settled orders.
        expect(JSON.stringify((prisma.orderLineUnit.findMany.mock.calls[0] as unknown[])[0])).not.toMatch(/claim/i);
    });

    it('leaves out a unit already taken back on a refund', async () => {
        const { adapter } = build([unitRow('u1', 'r1'), unitRow('u2', 'r2')], ['r2']);
        const units = await adapter.findAccruableUnitsForOrder('o1');
        expect(units.map((u) => u.orderLineUnitId)).toEqual(['u1']);
    });

    it('an order that is not settled has nothing to accrue', async () => {
        const { adapter } = build([]);
        expect(await adapter.findAccruableUnitsForOrder('o1')).toEqual([]);
    });

    it('lists settled orders paid before the cutoff for the quarterly catch-up', async () => {
        const { adapter, prisma } = build([]);
        const to = new Date('2026-07-01T00:00:00Z');
        expect(await adapter.listSettledOrderIds({ from: null, to, afterId: 'o0', take: 50 })).toEqual(['o1']);
        expect(prisma.order.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ paidAt: { lt: to }, id: { gt: 'o0' } }),
            take: 50,
        }));
    });
});
