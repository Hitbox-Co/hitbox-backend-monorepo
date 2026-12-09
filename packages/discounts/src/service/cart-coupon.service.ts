import { randomUUID } from 'node:crypto';
import { COUPON_ERROR_CODES as E, CouponRejected } from '../domain/errors';
import type { CouponErrorCode } from '../domain/errors';
import type { DiscountRepository } from '../repository/discount.repository';
import { couponError } from './discount-pricing.service';

/** Upper bound on the list a buyer sees at once. */
const MARKET_COUPONS_MAX = 100;

/**
 * The coupon a buyer has put on their cart. Storing it only checks what does not depend on the
 * basket (code exists, is theirs, is live); the basket-dependent rules (minimum, targets, market)
 * are checked every time the cart is quoted and again at checkout. A code that stops being valid
 * is reported with its reason, never dropped silently.
 */
export class CartCouponService {
    constructor(private readonly repo: DiscountRepository) { }

    /** Why a code cannot be used by this buyer right now, or null. Basket-independent checks only. */
    private async problem(code: string, userId: string, now: Date): Promise<CouponErrorCode | null> {
        const coupon = await this.repo.findCouponByCode(code);
        if (!coupon) return E.INVALID_COUPON;
        return this.problemFor(coupon, userId, now);
    }

    private async problemFor(
        coupon: {
            id: string;
            isActive: boolean;
            assignedUserId: string | null;
            expiresAt: Date | null;
            maxRedemptions: number | null;
            maxPerUser: number | null;
            discount: { status: string; startsAt: Date | null; endsAt: Date | null };
        },
        userId: string,
        now: Date,
    ): Promise<CouponErrorCode | null> {
        if (coupon.assignedUserId && coupon.assignedUserId !== userId) return E.INVALID_COUPON;
        const d = coupon.discount;
        if (d.startsAt && now < d.startsAt) return E.COUPON_NOT_STARTED;
        if ((d.endsAt && now >= d.endsAt) || (coupon.expiresAt && now >= coupon.expiresAt)) return E.COUPON_EXPIRED;
        if (d.status !== 'ACTIVE' || !coupon.isActive) return E.COUPON_INACTIVE;
        const usage = await this.repo.couponUsage(this.repo.client, coupon.id, userId, now);
        if (coupon.maxRedemptions != null && usage.live >= coupon.maxRedemptions) return E.COUPON_USAGE_LIMIT_REACHED;
        if (coupon.maxPerUser != null && usage.byUser >= coupon.maxPerUser) return E.USER_USAGE_LIMIT_REACHED;
        return null;
    }

    async apply(userId: string, rawCode: string) {
        const code = rawCode.trim().toUpperCase();
        const now = new Date();
        const problem = await this.problem(code, userId, now);
        if (problem) throw couponError(new CouponRejected(problem));
        await this.repo.client.cartCoupon.upsert({
            where: { userId },
            create: { id: randomUUID(), userId, code, appliedAt: now },
            update: { code, appliedAt: now },
        });
        return { code, valid: true as const, reason: null };
    }

    async current(userId: string) {
        const row = await this.repo.client.cartCoupon.findUnique({ where: { userId } });
        if (!row) return null;
        const problem = await this.problem(row.code, userId, new Date());
        return { code: row.code, valid: problem === null, reason: problem };
    }

    async remove(userId: string): Promise<void> {
        await this.repo.client.cartCoupon.deleteMany({ where: { userId } });
    }

    /**
     * Codes a buyer may actually use that were handed to them (assigned to their account), still live.
     * Codes are never listed to anyone they were not assigned to.
     */
    async available(userId: string) {
        const now = new Date();
        const rows = await this.repo.client.coupon.findMany({
            where: {
                assignedUserId: userId,
                isActive: true,
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
                discount: { status: 'ACTIVE', OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
            },
            include: { discount: { select: { name: true, type: true, percentBps: true, endsAt: true } } },
            orderBy: { createdAt: 'desc' },
            take: 50,
        });
        const out = [];
        for (const c of rows) {
            if ((await this.problem(c.code, userId, now)) === null) {
                out.push({
                    code: c.code,
                    name: c.discount.name,
                    type: c.discount.type,
                    percentBps: c.discount.percentBps,
                    expiresAt: c.expiresAt ?? c.discount.endsAt,
                });
            }
        }
        return out;
    }

    /**
     * Codes a buyer can pick from in a market: those the admin made public plus those assigned to
     * them, live (started, not expired, active, usage left) and valid in `marketId`. A code never
     * listed here still works when typed. Basket rules (minimum, targets) are shown, not enforced.
     */
    async listForMarket(userId: string, marketId: string) {
        const now = new Date();
        const rows = await this.repo.client.coupon.findMany({
            where: {
                isActive: true,
                AND: [
                    { OR: [{ assignedUserId: userId }, { isPublic: true, assignedUserId: null }] },
                    { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
                    {
                        discount: {
                            status: 'ACTIVE',
                            archivedAt: null,
                            AND: [
                                { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
                                { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
                                // No market rows = every market, except a fixed amount, which needs its market's amount.
                                {
                                    OR: [
                                        { type: { not: 'FIXED_AMOUNT' }, markets: { none: {} } },
                                        { markets: { some: { marketId } } },
                                    ],
                                },
                            ],
                        },
                    },
                ],
            },
            include: { discount: { include: { markets: true } } },
            orderBy: [{ createdAt: 'desc' }],
            take: MARKET_COUPONS_MAX,
        });
        const out = [];
        for (const c of rows) {
            if ((await this.problemFor(c, userId, now)) !== null) continue;
            const d = c.discount;
            const market = d.markets.find((m) => m.marketId === marketId);
            const ends = [c.expiresAt, d.endsAt].filter((x): x is Date => x != null);
            out.push({
                code: c.code,
                name: d.name,
                description: d.description,
                type: d.type,
                scope: d.scope,
                percentBps: d.percentBps,
                fixedMinor: d.type === 'FIXED_AMOUNT' ? market?.fixedMinor ?? null : null,
                currency: market?.currency ?? null,
                maxDiscountMinor: d.maxDiscountMinor,
                minOrderMinor: d.minOrderMinor,
                firstOrderOnly: d.firstOrderOnly,
                newUserOnly: d.newUserOnly,
                assignedToYou: c.assignedUserId === userId,
                expiresAt: ends.length > 0 ? new Date(Math.min(...ends.map((x) => x.getTime()))) : null,
            });
        }
        return out;
    }
}
