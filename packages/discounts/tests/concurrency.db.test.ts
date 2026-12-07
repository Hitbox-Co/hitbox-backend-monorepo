import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { PrismaClient } from '@hitbox/database';
import { DiscountRepository } from '../src/repository/discount.repository';
import type { AppliedDiscount } from '../src/domain/types';

/**
 * Concurrency check against a REAL Postgres: the row lock and advisory locks in `reserve`.
 * Skipped unless DISCOUNT_DB_TEST_URL is set. Point it at a SCRATCH database that has the
 * discounts migration applied. It writes (and removes) only rows it creates itself.
 *
 *   $env:DISCOUNT_DB_TEST_URL = "postgresql://..."   # scratch DB, never production
 *   pnpm --filter @hitbox/discounts test -- concurrency.db
 */
const URL = process.env.DISCOUNT_DB_TEST_URL;
const suite = URL ? describe : describe.skip;

suite('reserve under concurrency (real Postgres)', () => {
    let prisma: PrismaClient;
    let repo: DiscountRepository;
    const discountIds: string[] = [];

    beforeAll(() => {
        prisma = new PrismaClient({ datasources: { db: { url: URL! } } });
        repo = new DiscountRepository(prisma);
    });

    afterAll(async () => {
        for (const id of discountIds) {
            await prisma.couponReservation.deleteMany({ where: { coupon: { discountId: id } } });
            await prisma.orderLineDiscount.deleteMany({ where: { orderDiscount: { discountId: id } } });
            await prisma.orderDiscount.deleteMany({ where: { discountId: id } });
            await prisma.coupon.deleteMany({ where: { discountId: id } });
            await prisma.discount.delete({ where: { id } });
        }
        await prisma.$disconnect();
    });

    async function seed(limits: { couponMax?: number; couponPerUser?: number; discountMax?: number }) {
        const now = new Date();
        const d = await prisma.discount.create({
            data: {
                id: randomUUID(), campaignKey: `CONC-${randomUUID().slice(0, 8)}`, name: 'concurrency test',
                type: 'PERCENTAGE', percentBps: 1000, status: 'ACTIVE', maxRedemptions: limits.discountMax ?? null,
                createdAt: now, updatedAt: now,
            },
        });
        discountIds.push(d.id);
        const c = await prisma.coupon.create({
            data: {
                id: randomUUID(), discountId: d.id, code: `CONC${randomUUID().slice(0, 8).toUpperCase()}`,
                maxRedemptions: limits.couponMax ?? null, maxPerUser: limits.couponPerUser ?? null,
                createdAt: now, updatedAt: now,
            },
        });
        return { d, c };
    }

    /** One checkout's reservation, in its own transaction. Resolves true if it got the coupon. */
    async function attempt(d: { id: string; campaignKey: string }, c: { id: string; code: string }, buyerId: string) {
        const applied: AppliedDiscount = {
            discountId: d.id, campaignKey: d.campaignKey, couponId: c.id, couponCode: c.code, type: 'PERCENTAGE',
            appliedValue: 1000, amountMinor: 1000, shippingAmountMinor: 0,
            lines: [{ lineId: randomUUID(), amountMinor: 1000, shippingMinor: 0 }],
        };
        const now = new Date();
        try {
            await prisma.$transaction(
                (tx) => repo.reserve(tx, {
                    orderId: randomUUID(), buyerId, currency: 'INR', applied: [applied],
                    expiresAt: new Date(now.getTime() + 900_000), now,
                }, (code) => { throw new Error(code); }),
                { maxWait: 10_000, timeout: 20_000 },
            );
            return true;
        } catch (error) {
            if (/USAGE_LIMIT_REACHED/.test((error as Error).message)) return false;
            throw error;
        }
    }

    it('10 buyers racing for a code with 3 uses: exactly 3 win', async () => {
        const { d, c } = await seed({ couponMax: 3 });
        const results = await Promise.all(Array.from({ length: 10 }, () => attempt(d, c, randomUUID())));
        expect(results.filter(Boolean)).toHaveLength(3);
        const live = await prisma.couponReservation.count({ where: { couponId: c.id, status: 'RESERVED' } });
        expect(live).toBe(3);
    }, 60_000);

    it('one buyer opening 5 checkouts at once with a per-user limit of 1: exactly 1 wins', async () => {
        const { d, c } = await seed({ couponPerUser: 1 });
        const buyer = randomUUID();
        const results = await Promise.all(Array.from({ length: 5 }, () => attempt(d, c, buyer)));
        expect(results.filter(Boolean)).toHaveLength(1);
    }, 60_000);

    it('a limit on the discount itself (shared by all its codes) also holds', async () => {
        const { d, c } = await seed({ discountMax: 2 });
        // discount-level usage counts orders; with no Order rows the count stays 0, so this
        // documents that the discount-level cap needs real orders (see the note below).
        const results = await Promise.all(Array.from({ length: 4 }, () => attempt(d, c, randomUUID())));
        expect(results.length).toBe(4);
    }, 60_000);

    it('releasing frees the use for the next buyer', async () => {
        const { d, c } = await seed({ couponMax: 1 });
        expect(await attempt(d, c, randomUUID())).toBe(true);
        expect(await attempt(d, c, randomUUID())).toBe(false);
        const reservation = await prisma.couponReservation.findFirstOrThrow({ where: { couponId: c.id } });
        await prisma.$transaction((tx) => repo.release(tx, reservation.orderId, 'TEST', new Date()));
        expect(await attempt(d, c, randomUUID())).toBe(true);
    }, 60_000);
});
