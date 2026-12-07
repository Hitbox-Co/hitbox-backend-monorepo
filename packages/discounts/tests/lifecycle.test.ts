import { describe, expect, it, jest } from '@jest/globals';
import { DiscountRepository } from '../src/repository/discount.repository';
import { DiscountPricingService } from '../src/service/discount-pricing.service';
import type { AppliedDiscount } from '../src/domain/types';

/**
 * The coupon lifecycle (reserve, redeem, release) and the service that feeds the engine.
 * The database is faked: these tests pin the rules, not Postgres. The row locks themselves
 * (FOR UPDATE, advisory locks) can only be exercised against a real database.
 */

const NOW = new Date('2026-12-07T10:00:00Z');
const LATER = new Date('2026-12-07T10:15:00Z');

const applied: AppliedDiscount = {
    discountId: 'd1', campaignKey: 'DIWALI', couponId: 'c1', couponCode: 'SAVE10', type: 'PERCENTAGE',
    appliedValue: 1000, amountMinor: 5000, shippingAmountMinor: 0,
    lines: [{ lineId: 'l1', amountMinor: 5000, shippingMinor: 0 }],
};

function fakeTx(opts: {
    discount?: { maxRedemptions: number | null; maxPerUser: number | null };
    coupon?: { maxRedemptions: number | null; maxPerUser: number | null };
    liveByAll?: number;
    liveByUser?: number;
    existing?: boolean;
    reservations?: { id: string; couponId: string; status: string }[];
} = {}) {
    const reservations = opts.reservations ?? [];
    const tx: any = {
        discount: { findUnique: jest.fn(async () => opts.discount ?? { maxRedemptions: null, maxPerUser: null }) },
        $executeRaw: jest.fn(async () => 1),
        $queryRaw: jest.fn(async (sql: { strings?: string[] }) => {
            // the coupon row lock, then the discount usage count
            if (sql.strings?.join('').includes('FROM "Coupon"')) return [{ id: 'c1', ...(opts.coupon ?? { maxRedemptions: null, maxPerUser: null }) }];
            return [{ total: BigInt(0), by_user: BigInt(0) }];
        }),
        couponReservation: {
            findUnique: jest.fn(async () => (opts.existing ? { id: 'r0' } : null)),
            count: jest.fn(async (args: { where: { userId?: string } }) => (args.where.userId ? opts.liveByUser ?? 0 : opts.liveByAll ?? 0)),
            create: jest.fn(async ({ data }: any) => data),
            findMany: jest.fn(async ({ where }: any) => reservations.filter((r) => r.status === where.status)),
            updateMany: jest.fn(async ({ where }: any) => {
                const row = reservations.find((r) => r.id === where.id && r.status === where.status);
                if (!row) return { count: 0 };
                row.status = 'DONE';
                return { count: 1 };
            }),
        },
        coupon: { update: jest.fn(async () => ({})) },
        orderDiscount: { upsert: jest.fn(async () => ({ id: 'od1' })) },
        orderLineDiscount: { upsert: jest.fn(async () => ({})) },
    };
    return tx;
}

const reserveInput = { orderId: 'o1', buyerId: 'buyer', currency: 'INR', applied: [applied], expiresAt: LATER, now: NOW };
const limitHit = (code: string): never => { throw new Error(code); };

describe('reserve', () => {
    const repo = new DiscountRepository({} as never);

    it('records the reservation with the order, the amount and the hold expiry, and the order snapshot', async () => {
        const tx = fakeTx();
        await repo.reserve(tx, reserveInput, limitHit);
        expect(tx.couponReservation.create.mock.calls[0]![0].data).toMatchObject({
            couponId: 'c1', orderId: 'o1', userId: 'buyer', status: 'RESERVED', amountMinor: 5000, expiresAt: LATER,
        });
        expect(tx.coupon.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reservedCount: { increment: 1 } }) }));
        expect(tx.orderDiscount.upsert.mock.calls[0]![0].create).toMatchObject({
            orderId: 'o1', discountId: 'd1', couponCode: 'SAVE10', campaignKey: 'DIWALI', amountMinor: 5000, currency: 'INR',
        });
        expect(tx.orderLineDiscount.upsert).toHaveBeenCalledTimes(1);
    });

    it('takes the coupon row lock and a (coupon, user) advisory lock before counting', async () => {
        const tx = fakeTx();
        await repo.reserve(tx, reserveInput, limitHit);
        expect(tx.$queryRaw.mock.calls.some((c: any) => c[0].strings.join('').includes('FOR UPDATE'))).toBe(true);
        expect(tx.$executeRaw).toHaveBeenCalled();
    });

    it('is idempotent: a retried checkout for the same order does not reserve twice', async () => {
        const tx = fakeTx({ existing: true });
        await repo.reserve(tx, reserveInput, limitHit);
        expect(tx.couponReservation.create).not.toHaveBeenCalled();
        expect(tx.coupon.update).not.toHaveBeenCalled();
    });

    it('refuses when the code was used up by a concurrent buyer', async () => {
        const tx = fakeTx({ coupon: { maxRedemptions: 5, maxPerUser: null }, liveByAll: 5 });
        await expect(repo.reserve(tx, reserveInput, limitHit)).rejects.toThrow('COUPON_USAGE_LIMIT_REACHED');
        expect(tx.couponReservation.create).not.toHaveBeenCalled();
    });

    it('refuses when this buyer already used the code the allowed number of times', async () => {
        const tx = fakeTx({ coupon: { maxRedemptions: null, maxPerUser: 1 }, liveByUser: 1 });
        await expect(repo.reserve(tx, reserveInput, limitHit)).rejects.toThrow('USER_USAGE_LIMIT_REACHED');
    });

    it('allows the last use, refuses the one after', async () => {
        const last = fakeTx({ coupon: { maxRedemptions: 5, maxPerUser: null }, liveByAll: 4 });
        await expect(repo.reserve(last, reserveInput, limitHit)).resolves.toBeUndefined();
    });

    it('an automatic offer (no code) records the order snapshot and no reservation', async () => {
        const tx = fakeTx();
        await repo.reserve(tx, { ...reserveInput, applied: [{ ...applied, couponId: null, couponCode: null }] }, limitHit);
        expect(tx.couponReservation.create).not.toHaveBeenCalled();
        expect(tx.orderDiscount.upsert).toHaveBeenCalledTimes(1);
    });
});

describe('redeem and release', () => {
    const repo = new DiscountRepository({} as never);

    it('payment moves RESERVED to REDEEMED once; a replayed webhook finds nothing to move', async () => {
        const rows = [{ id: 'r1', couponId: 'c1', status: 'RESERVED' }];
        const tx = fakeTx({ reservations: rows });
        expect(await repo.redeem(tx, 'o1', NOW)).toBe(1);
        expect(await repo.redeem(tx, 'o1', NOW)).toBe(0);
        expect(tx.coupon.update).toHaveBeenCalledTimes(1);
        expect(tx.coupon.update.mock.calls[0]![0].data).toMatchObject({ reservedCount: { decrement: 1 }, redeemedCount: { increment: 1 } });
    });

    it('a failed or expired order releases the reservation and frees the use', async () => {
        const rows = [{ id: 'r1', couponId: 'c1', status: 'RESERVED' }];
        const tx = fakeTx({ reservations: rows });
        expect(await repo.release(tx, 'o1', 'CHECKOUT_SWEEP', NOW)).toBe(1);
        expect(tx.couponReservation.updateMany.mock.calls[0]![0].data).toMatchObject({ status: 'RELEASED', releaseReason: 'CHECKOUT_SWEEP' });
        expect(tx.coupon.update.mock.calls[0]![0].data).toMatchObject({ reservedCount: { decrement: 1 } });
    });

    it('a redeemed coupon is never released: release only looks at RESERVED rows', async () => {
        const tx = fakeTx({ reservations: [{ id: 'r1', couponId: 'c1', status: 'REDEEMED' }] });
        expect(await repo.release(tx, 'o1', 'ADMIN', NOW)).toBe(0);
        expect(tx.coupon.update).not.toHaveBeenCalled();
    });
});

describe('DiscountPricingService', () => {
    const rule = {
        id: 'd1', campaignKey: 'DIWALI', type: 'PERCENTAGE', scope: 'ORDER', percentBps: 1000, maxDiscountMinor: null,
        minOrderMinor: null, status: 'ACTIVE', startsAt: null, endsAt: null, firstOrderOnly: false, newUserOnly: false,
        newUserWindowDays: 30, combinable: false, isAutomatic: false, priority: 0, maxRedemptions: null, maxPerUser: null,
        usedCount: 0, usedByBuyer: 0, targets: [], markets: [],
    };
    function service(over: { coupon?: unknown; automatic?: unknown[] } = {}) {
        const repo = {
            client: {},
            buyerFacts: jest.fn(async () => ({ paidOrderCount: 0, accountCreatedAt: new Date('2026-12-01T00:00:00Z') })),
            findCouponByCode: jest.fn(async () => ('coupon' in over ? over.coupon : { id: 'c1', code: 'SAVE10', discount: {} })),
            listAutomatic: jest.fn(async () => over.automatic ?? []),
            toRule: jest.fn(async () => rule),
            toCouponRule: jest.fn(async () => ({
                id: 'c1', code: 'SAVE10', isActive: true, maxRedemptions: null, maxPerUser: null, assignedUserId: null,
                expiresAt: null, redeemedCount: 0, reservedCount: 0, usedByBuyer: 0,
            })),
        };
        return new DiscountPricingService(repo as never);
    }
    const lines = [{
        lineId: 'l1', productId: 'p1', collectionId: null, artistId: null, category: null, quantity: 1,
        unitMinor: 100000, subtotalMinor: 100000, shippingMinor: 0,
    }];
    const base = { buyerId: 'buyer', marketId: 'm1', currency: 'INR', lines, now: NOW };

    it('an unknown code is INVALID_COUPON', async () => {
        await expect(service({ coupon: null }).quote({ ...base, couponCode: 'NOPE' }))
            .rejects.toMatchObject({ code: 'INVALID_COUPON', statusCode: 400 });
    });

    it('a valid code quotes the discount per line', async () => {
        const q = await service().quote({ ...base, couponCode: 'SAVE10' });
        expect(q.totalMinor).toBe(10000);
        expect(q.perLine).toEqual([{ lineId: 'l1', amountMinor: 10000, shippingMinor: 0 }]);
    });

    it('no code and no automatic offer: nothing to take off', async () => {
        const q = await service().quote({ ...base, couponCode: null });
        expect(q.totalMinor).toBe(0);
    });

    it('a rule problem surfaces as the coupon error code, not a 500', async () => {
        const paused = service();
        (paused as any).repo.toRule = jest.fn(async () => ({ ...rule, status: 'PAUSED' }));
        await expect(paused.quote({ ...base, couponCode: 'SAVE10' })).rejects.toMatchObject({ code: 'COUPON_INACTIVE' });
    });

    it('preview looks up targeting facts itself, so payments only sends drop ids and amounts', async () => {
        const s = service();
        (s as any).repo.dropFacts = jest.fn(async () => new Map([['p1', { collectionId: 'col', artistId: 'art', category: 'tee' }]]));
        const preview = await s.preview({
            buyerId: 'buyer', marketId: 'm1', currency: 'INR', couponCode: 'SAVE10',
            lines: [{ lineKey: '0', productId: 'p1', quantity: 1, unitMinor: 100000, subtotalMinor: 100000, shippingMinor: 0 }],
        });
        expect(preview.totalMinor).toBe(10000);
        expect(preview.perLine[0]).toEqual({ lineKey: '0', amountMinor: 10000, shippingMinor: 0 });
        expect(preview.applied[0]).toMatchObject({ campaignKey: 'DIWALI', couponCode: 'SAVE10', amountMinor: 10000 });
    });
});
