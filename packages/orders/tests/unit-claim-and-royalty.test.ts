import { describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@hitbox/database';
import { OrderWriteRepository } from '../src/repository/order-write.repository';
import { OrderRevenueAdapter } from '../src/domain/order-ledger.adapter';

/**
 * A claim and a royalty belong to ONE unit of an order, not to the order:
 * an order can hold three units, from two drops, by two artists.
 */

const D = (v: string) => new Prisma.Decimal(v);

function repoWith(prisma: Record<string, unknown>) {
    return new OrderWriteRepository(prisma as never);
}

describe('linkClaim', () => {
    function build(opts: { units?: { id: string; reservationId: string | null; orderId: string }[]; released?: string[]; markCount?: number; legacyOrder?: string | null } = {}) {
        const unitUpdate = jest.fn(async () => ({ count: opts.markCount ?? 1 }));
        const orderUpdate = jest.fn(async () => ({ count: 1 }));
        const prisma = {
            orderLineUnit: {
                findMany: jest.fn(async () => (opts.units ?? []).map((u) => ({ id: u.id, reservationId: u.reservationId, orderLine: { orderId: u.orderId } }))),
                updateMany: unitUpdate,
            },
            inventoryReservation: {
                findMany: jest.fn(async () => (opts.released ?? []).map((id) => ({ id }))),
            },
            order: {
                findFirst: jest.fn(async () => (opts.legacyOrder ? { id: opts.legacyOrder } : null)),
                updateMany: orderUpdate,
            },
        };
        return { repo: repoWith(prisma), prisma, unitUpdate, orderUpdate };
    }
    const INPUT = { skuId: 'sku-1', claimId: 'c1', claimedAt: new Date('2026-12-04T10:00:00Z') };

    it('records the claim on the unit, and the order keeps the first one', async () => {
        const { repo, unitUpdate, orderUpdate } = build({ units: [{ id: 'u1', reservationId: 'r1', orderId: 'o1' }] });
        expect(await repo.linkClaim(INPUT)).toBe('o1');
        expect(unitUpdate.mock.calls[0]![0]).toMatchObject({ where: { id: 'u1', claimId: null }, data: { claimId: 'c1' } });
        // Guarded on claimId null: a second unit's claim does not overwrite the first.
        expect(orderUpdate.mock.calls[0]![0]).toMatchObject({ where: { id: 'o1', claimId: null }, data: { claimId: 'c1' } });
    });

    it('skips the old row of a unit that went back into stock and was sold again', async () => {
        const { repo, unitUpdate } = build({
            units: [
                { id: 'u-new', reservationId: 'r-new', orderId: 'o2' },
                { id: 'u-old', reservationId: 'r-old', orderId: 'o1' },
            ],
            released: ['r-new'], // pretend the newest is the stale one
        });
        expect(await repo.linkClaim(INPUT)).toBe('o1');
        expect(unitUpdate.mock.calls[0]![0]).toMatchObject({ where: { id: 'u-old', claimId: null } });
    });

    it('a re-delivered event that finds the unit already claimed changes nothing', async () => {
        const { repo, unitUpdate } = build({ units: [{ id: 'u1', reservationId: null, orderId: 'o1' }], markCount: 0 });
        expect(await repo.linkClaim(INPUT)).toBeNull();
        expect(unitUpdate).toHaveBeenCalledTimes(1);
    });

    it('an order with no unit rows is found by its own sku, as before', async () => {
        const { repo, orderUpdate } = build({ legacyOrder: 'o-old' });
        expect(await repo.linkClaim(INPUT)).toBe('o-old');
        expect(orderUpdate.mock.calls[0]![0]).toMatchObject({ where: { id: 'o-old', claimId: null } });
    });

    it('nothing sold on that unit: no link', async () => {
        const { repo } = build();
        expect(await repo.linkClaim(INPUT)).toBeNull();
    });
});

describe('royalty accrual snapshot', () => {
    const prices = [
        { marketId: 'm-in', variantId: null, costOfGoods: D('450.00') },
        { marketId: 'm-in', variantId: 'v1', costOfGoods: D('400.00') },
        { marketId: 'm-us', variantId: null, costOfGoods: D('9.00') },
    ];
    function unitRow(over: { unitPrice?: string; variantId?: string | null; marketId?: string; artistId?: string | null } = {}) {
        return {
            skuId: 'sku-2',
            reservationId: 'r2',
            orderLine: {
                productId: 'drop-2',
                variantId: over.variantId === undefined ? 'v1' : over.variantId,
                unitPrice: D(over.unitPrice ?? '2000.00'),
                order: { id: 'o1', buyerId: 'buyer', status: 'PAID', organizationId: 'org', marketId: over.marketId ?? 'm-in', currency: 'INR' },
                drop: { collectionId: 'col-2', artistId: over.artistId === undefined ? 'artist-2' : over.artistId, dropPrices: prices },
            },
        };
    }
    function adapter(unit: ReturnType<typeof unitRow> | null, legacy: unknown = null) {
        const repo = {
            findAccruableUnitForSku: jest.fn(async () => unit),
            findAccruableOrderForSku: jest.fn(async () => legacy),
        };
        return { adapter: new OrderRevenueAdapter(repo as never), repo };
    }

    it('is the one unit: its line\'s unit price, its drop\'s cost, its artist, quantity 1', async () => {
        const { adapter: a } = adapter(unitRow());
        expect(await a.findAccruableOrderForSku('sku-2')).toEqual({
            orderId: 'o1',
            status: 'PAID',
            buyerId: 'buyer',
            organizationId: 'org',
            productId: 'drop-2',
            collectionId: 'col-2',
            artistId: 'artist-2',
            marketId: 'm-in',
            grossRevenue: '2000.00',
            costOfGoods: '400.00',
            currency: 'INR',
            quantity: 1,
        });
    });

    it('never counts the other lines of the order, nor shipping: gross is the unit price', async () => {
        // The order may total far more; the snapshot is built from the line alone.
        const { adapter: a } = adapter(unitRow({ unitPrice: '1499.50' }));
        expect((await a.findAccruableOrderForSku('sku-2'))!.grossRevenue).toBe('1499.50');
    });

    it('costs the unit in its own market, falling back from the variant to the market', async () => {
        expect((await adapter(unitRow({ variantId: 'other' })).adapter.findAccruableOrderForSku('s'))!.costOfGoods).toBe('450.00');
        expect((await adapter(unitRow({ marketId: 'm-us', variantId: null })).adapter.findAccruableOrderForSku('s'))!.costOfGoods).toBe('9.00');
    });

    it('a cost nobody recorded is null (royalty on gross, and the accrual logs it)', async () => {
        expect((await adapter(unitRow({ marketId: 'm-none' })).adapter.findAccruableOrderForSku('s'))!.costOfGoods).toBeNull();
    });

    it('a unit with no unit row falls back to the whole order, as before', async () => {
        const legacy = {
            id: 'o-old', buyerId: 'b', status: 'DELIVERED', organizationId: 'org', productId: 'drop-1', variantId: null,
            marketId: 'm-in', quantity: 1, amount: D('999.00'), currency: 'INR',
            drop: { collectionId: null, artistId: 'artist-1', dropPrices: [{ marketId: 'm-in', variantId: null, costOfGoods: D('300.00') }] },
        };
        const { adapter: a, repo } = adapter(null, legacy);
        expect(await a.findAccruableOrderForSku('sku-old')).toMatchObject({ orderId: 'o-old', grossRevenue: '999.00', costOfGoods: '300.00', quantity: 1 });
        expect(repo.findAccruableOrderForSku).toHaveBeenCalled();
    });

    it('nothing sold on that unit: null', async () => {
        expect(await adapter(null).adapter.findAccruableOrderForSku('x')).toBeNull();
    });
});

describe('findAccruableUnitForSku', () => {
    it('only a sold order counts, and a unit whose hold was released is not the live one', async () => {
        const findMany = jest.fn(async () => [
            { skuId: 's', reservationId: 'r-stale', orderLine: {} },
            { skuId: 's', reservationId: 'r-live', orderLine: {} },
        ]);
        const prisma = {
            orderLineUnit: { findMany },
            inventoryReservation: { findMany: jest.fn(async () => [{ id: 'r-stale' }]) },
        };
        const row = await repoWith(prisma).findAccruableUnitForSku('s');
        expect(row).toMatchObject({ reservationId: 'r-live' });
        expect((findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where).toMatchObject({
            skuId: 's',
            orderLine: { order: { status: { in: ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] } } },
        });
    });
});
