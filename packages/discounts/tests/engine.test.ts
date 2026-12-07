import { describe, expect, it } from '@jest/globals';
import { allocate, percentOf } from '../src/domain/money';
import { evaluate, validate } from '../src/domain/engine';
import { CouponRejected } from '../src/domain/errors';
import type { CartLine, Candidate, CouponRule, DiscountRule, EvalContext } from '../src/domain/types';

const NOW = new Date('2026-12-07T10:00:00Z');

function line(id: string, subtotalMinor: number, over: Partial<CartLine> = {}): CartLine {
    return {
        lineId: id, productId: `p-${id}`, collectionId: null, artistId: null, category: null,
        quantity: 1, unitMinor: subtotalMinor, subtotalMinor, shippingMinor: 0, ...over,
    };
}

function ctx(lines: CartLine[], over: Partial<EvalContext> = {}): EvalContext {
    return {
        now: NOW, buyerId: 'buyer', marketId: 'm-in', currency: 'INR', lines,
        buyer: { paidOrderCount: 0, accountCreatedAt: new Date('2026-12-01T00:00:00Z') }, ...over,
    };
}

function rule(over: Partial<DiscountRule> = {}): DiscountRule {
    return {
        id: 'd1', campaignKey: 'TEST', type: 'PERCENTAGE', scope: 'ORDER', percentBps: 1000,
        maxDiscountMinor: null, minOrderMinor: null, status: 'ACTIVE', startsAt: null, endsAt: null,
        firstOrderOnly: false, newUserOnly: false, newUserWindowDays: 30, combinable: false,
        isAutomatic: false, priority: 0, maxRedemptions: null, maxPerUser: null, usedCount: 0,
        usedByBuyer: 0, targets: [], markets: [], ...over,
    };
}

function coupon(over: Partial<CouponRule> = {}): CouponRule {
    return {
        id: 'c1', code: 'SAVE10', isActive: true, maxRedemptions: null, maxPerUser: null,
        assignedUserId: null, expiresAt: null, redeemedCount: 0, reservedCount: 0, usedByBuyer: 0, ...over,
    };
}

const cand = (r: DiscountRule, c: CouponRule | null = null): Candidate => ({ rule: r, coupon: c });
const codeOf = (fn: () => unknown) => {
    try { fn(); } catch (e) { return (e as CouponRejected).code; }
    return 'NO_ERROR';
};

describe('money', () => {
    it('percent rounds down, never up', () => {
        expect(percentOf(999, 1000)).toBe(99);
        expect(percentOf(1, 5000)).toBe(0);
    });
    it('allocation always adds up and ties go to the earlier line', () => {
        expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
        expect(allocate(1, [5, 5])).toEqual([1, 0]);
        expect(allocate(10, [0, 100])).toEqual([0, 10]);
        const shares = allocate(777, [1999, 3001, 4999]);
        expect(shares.reduce((a, b) => a + b, 0)).toBe(777);
    });
});

describe('calculation', () => {
    it('percentage discount, spread across lines to the exact total', () => {
        const lines = [line('a', 1999), line('b', 3001)];
        const r = evaluate(ctx(lines), { coupon: cand(rule({ percentBps: 1000 }), coupon()), automatic: [] });
        expect(r.totalDiscountMinor).toBe(500); // floor(5000 * 10%)
        expect(r.perLine.map((l) => l.amountMinor).reduce((a, b) => a + b, 0)).toBe(500);
    });

    it('fixed amount comes from the buyer market and never exceeds the eligible total', () => {
        const fixed = rule({ type: 'FIXED_AMOUNT', percentBps: null, markets: [{ marketId: 'm-in', fixedMinor: 9000, currency: 'INR' }] });
        expect(evaluate(ctx([line('a', 20000)]), { coupon: cand(fixed, coupon()), automatic: [] }).totalDiscountMinor).toBe(9000);
        expect(evaluate(ctx([line('a', 5000)]), { coupon: cand(fixed, coupon()), automatic: [] }).totalDiscountMinor).toBe(5000);
    });

    it('the cap applies to a percentage', () => {
        const r = evaluate(ctx([line('a', 100000)]), { coupon: cand(rule({ percentBps: 5000, maxDiscountMinor: 2500 }), coupon()), automatic: [] });
        expect(r.totalDiscountMinor).toBe(2500);
    });

    it('free shipping zeroes the shipping of eligible lines and touches nothing else', () => {
        const lines = [line('a', 5000, { shippingMinor: 400 }), line('b', 5000, { shippingMinor: 600 })];
        const r = evaluate(ctx(lines), { coupon: cand(rule({ type: 'FREE_SHIPPING', percentBps: null }), coupon()), automatic: [] });
        expect(r.totalShippingWaivedMinor).toBe(1000);
        expect(r.perLine.map((l) => l.amountMinor)).toEqual([0, 0]);
    });

    it('a product-scoped discount only touches the matching line', () => {
        const lines = [line('a', 10000, { artistId: 'art-1' }), line('b', 10000, { artistId: 'art-2' })];
        const r = evaluate(ctx(lines), {
            coupon: cand(rule({ scope: 'PRODUCT', targets: [{ kind: 'ARTIST', mode: 'INCLUDE', targetRef: 'art-1' }] }), coupon()),
            automatic: [],
        });
        expect(r.perLine).toEqual([
            { lineId: 'a', amountMinor: 1000, shippingMinor: 0 },
            { lineId: 'b', amountMinor: 0, shippingMinor: 0 },
        ]);
    });
});

describe('validation, in order', () => {
    const lines = [line('a', 10000)];
    const check = (r: DiscountRule, c: CouponRule | null, over: Partial<EvalContext> = {}) =>
        codeOf(() => validate(ctx(lines, over), r, c));

    it('another buyer\'s assigned code looks like a code that does not exist', () => {
        expect(check(rule(), coupon({ assignedUserId: 'someone-else' }))).toBe('INVALID_COUPON');
    });
    it('not started, expired, inactive', () => {
        expect(check(rule({ startsAt: new Date('2026-12-08T00:00:00Z') }), coupon())).toBe('COUPON_NOT_STARTED');
        expect(check(rule({ endsAt: new Date('2026-12-07T09:00:00Z') }), coupon())).toBe('COUPON_EXPIRED');
        expect(check(rule(), coupon({ expiresAt: new Date('2026-12-07T09:00:00Z') }))).toBe('COUPON_EXPIRED');
        expect(check(rule({ status: 'PAUSED' }), coupon())).toBe('COUPON_INACTIVE');
        expect(check(rule(), coupon({ isActive: false }))).toBe('COUPON_INACTIVE');
    });
    it('usage limits: total and per user', () => {
        expect(check(rule(), coupon({ maxRedemptions: 5, redeemedCount: 3, reservedCount: 2 }))).toBe('COUPON_USAGE_LIMIT_REACHED');
        expect(check(rule({ maxRedemptions: 1, usedCount: 1 }), coupon())).toBe('COUPON_USAGE_LIMIT_REACHED');
        expect(check(rule(), coupon({ maxPerUser: 1, usedByBuyer: 1 }))).toBe('USER_USAGE_LIMIT_REACHED');
    });
    it('minimum order, market, currency', () => {
        expect(check(rule({ minOrderMinor: 20000 }), coupon())).toBe('MINIMUM_ORDER_NOT_MET');
        expect(check(rule({ markets: [{ marketId: 'm-us', fixedMinor: null, currency: null }] }), coupon())).toBe('MARKET_NOT_SUPPORTED');
        const fixedUsd = rule({ type: 'FIXED_AMOUNT', markets: [{ marketId: 'm-in', fixedMinor: 500, currency: 'USD' }] });
        expect(check(fixedUsd, coupon())).toBe('CURRENCY_MISMATCH');
    });
    it('eligibility of products and exclusions', () => {
        const product = rule({ scope: 'PRODUCT', targets: [{ kind: 'PRODUCT', mode: 'INCLUDE', targetRef: 'other' }] });
        expect(check(product, coupon())).toBe('PRODUCT_NOT_ELIGIBLE');
        const excluded = rule({ targets: [{ kind: 'PRODUCT', mode: 'EXCLUDE', targetRef: 'p-a' }] });
        expect(check(excluded, coupon())).toBe('EXCLUDED_PRODUCT_IN_CART');
    });
    it('first-order and new-user rules', () => {
        expect(check(rule({ firstOrderOnly: true }), coupon(), { buyer: { paidOrderCount: 1, accountCreatedAt: NOW } })).toBe('FIRST_ORDER_ONLY');
        expect(check(rule({ newUserOnly: true }), coupon(), { buyer: { paidOrderCount: 0, accountCreatedAt: new Date('2026-01-01T00:00:00Z') } })).toBe('NEW_USER_ONLY');
        expect(check(rule({ newUserOnly: true }), coupon())).toBe('NO_ERROR');
    });
    it('a clean coupon passes', () => {
        expect(check(rule(), coupon())).toBe('NO_ERROR');
    });
});

describe('stacking', () => {
    const lines = [line('a', 10000)];
    const auto = (id: string, over: Partial<DiscountRule>) => cand(rule({ id, isAutomatic: true, ...over }));

    it('a non-combinable code excludes automatic discounts', () => {
        const r = evaluate(ctx(lines), { coupon: cand(rule({ id: 'code' }), coupon()), automatic: [auto('auto', { combinable: true })] });
        expect(r.applied.map((a) => a.discountId)).toEqual(['code']);
        expect(r.skipped).toEqual([{ discountId: 'auto', reason: 'COUPON_NOT_COMBINABLE' }]);
    });

    it('a combinable code stacks on the REMAINING amount, so two 10% give 19%', () => {
        const r = evaluate(ctx(lines), {
            coupon: cand(rule({ id: 'code', combinable: true, priority: 2 }), coupon()),
            automatic: [auto('auto', { combinable: true, priority: 1 })],
        });
        expect(r.totalDiscountMinor).toBe(1900);
    });

    it('with no code, a non-combinable automatic discount applies alone and wins by priority', () => {
        const r = evaluate(ctx(lines), {
            coupon: null,
            automatic: [auto('low', { priority: 1, percentBps: 500 }), auto('high', { priority: 9, percentBps: 2000 })],
        });
        expect(r.applied.map((a) => a.discountId)).toEqual(['high']);
        expect(r.totalDiscountMinor).toBe(2000);
    });

    it('the total can never exceed what the cart costs', () => {
        const r = evaluate(ctx([line('a', 1000)]), {
            coupon: cand(rule({ id: 'code', combinable: true, percentBps: 9000 }), coupon()),
            automatic: [auto('auto', { combinable: true, percentBps: 9000 })],
        });
        expect(r.totalDiscountMinor).toBeLessThanOrEqual(1000);
    });

    it('a bad code throws; a bad automatic discount is only skipped', () => {
        expect(() => evaluate(ctx(lines), { coupon: cand(rule({ status: 'PAUSED' }), coupon()), automatic: [] })).toThrow(CouponRejected);
        const r = evaluate(ctx(lines), { coupon: null, automatic: [auto('paused', { status: 'PAUSED' })] });
        expect(r.totalDiscountMinor).toBe(0);
        expect(r.skipped).toEqual([{ discountId: 'paused', reason: 'COUPON_INACTIVE' }]);
    });
});
