import { describe, expect, it, jest } from '@jest/globals';
import { listMarketCouponsQuerySchema } from '../src/dto/discounts.dto';
import { CartCouponService } from '../src/service/cart-coupon.service';

const MARKET = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const FUTURE = new Date(Date.now() + 86_400_000);

function row(over: Record<string, unknown> = {}, discount: Record<string, unknown> = {}) {
    return {
        id: 'c1', code: 'SAVE10', isActive: true, assignedUserId: null, expiresAt: null,
        maxRedemptions: null, maxPerUser: null,
        discount: {
            name: 'Ten off', description: null, type: 'PERCENTAGE', scope: 'ORDER', status: 'ACTIVE',
            startsAt: null, endsAt: null, percentBps: 1000, maxDiscountMinor: null, minOrderMinor: 50000,
            firstOrderOnly: false, newUserOnly: false, markets: [], ...discount,
        },
        ...over,
    };
}

function build(rows: unknown[], usage = { live: 0, byUser: 0, redeemed: 0, reserved: 0 }) {
    const findMany = jest.fn(async (_args: unknown) => rows);
    const repo = {
        client: { coupon: { findMany } },
        couponUsage: jest.fn(async () => usage),
    };
    return { service: new CartCouponService(repo as never), findMany };
}

describe('GET /coupons?marketId=', () => {
    it('needs a market id', () => {
        expect(listMarketCouponsQuerySchema.safeParse({}).success).toBe(false);
        expect(listMarketCouponsQuerySchema.safeParse({ marketId: 'x' }).success).toBe(false);
        expect(listMarketCouponsQuerySchema.safeParse({ marketId: MARKET }).success).toBe(true);
    });

    it('queries only public or own coupons, live, in the market', async () => {
        const { service, findMany } = build([]);
        await service.listForMarket(USER, MARKET);
        const where = (findMany.mock.calls[0]![0] as { where: Record<string, unknown> }).where;
        const json = JSON.stringify(where);
        expect(where.isActive).toBe(true);
        expect(json).toContain('"isPublic":true');
        expect(json).toContain(USER);
        expect(json).toContain(MARKET);
        expect(json).toContain('"status":"ACTIVE"');
    });

    it('returns the buyer-facing shape with the earliest expiry', async () => {
        const soon = new Date(Date.now() + 3_600_000);
        const { service } = build([row({ expiresAt: soon }, { endsAt: FUTURE })]);
        const [c] = await service.listForMarket(USER, MARKET);
        expect(c).toMatchObject({
            code: 'SAVE10', type: 'PERCENTAGE', percentBps: 1000, minOrderMinor: 50000,
            assignedToYou: false, expiresAt: soon,
        });
    });

    it("shows a fixed discount's amount for the requested market", async () => {
        const { service } = build([row({}, {
            type: 'FIXED_AMOUNT', percentBps: null,
            markets: [{ marketId: 'other', fixedMinor: 1, currency: 'USD' }, { marketId: MARKET, fixedMinor: 20000, currency: 'INR' }],
        })]);
        const [c] = await service.listForMarket(USER, MARKET);
        expect(c).toMatchObject({ fixedMinor: 20000, currency: 'INR' });
    });

    it('drops codes the buyer has used up, or that ran out', async () => {
        const perUser = build([row({ maxPerUser: 1 })], { live: 1, byUser: 1, redeemed: 1, reserved: 0 });
        expect(await perUser.service.listForMarket(USER, MARKET)).toEqual([]);
        const total = build([row({ maxRedemptions: 5 })], { live: 5, byUser: 0, redeemed: 5, reserved: 0 });
        expect(await total.service.listForMarket(USER, MARKET)).toEqual([]);
    });

    it('drops anything expired, inactive or assigned to someone else, even if the query let it through', async () => {
        const past = new Date(Date.now() - 1000);
        const { service } = build([
            row({ expiresAt: past }),
            row({ isActive: false }),
            row({ assignedUserId: 'someone-else' }),
            row({}, { endsAt: past }),
            row({}, { status: 'PAUSED' }),
        ]);
        expect(await service.listForMarket(USER, MARKET)).toEqual([]);
    });
});
