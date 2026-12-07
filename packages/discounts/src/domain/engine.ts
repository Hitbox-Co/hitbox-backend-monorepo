import { COUPON_ERROR_CODES as E, CouponRejected } from './errors';
import { allocate, percentOf } from './money';
import type {
    AppliedDiscount,
    CartLine,
    Candidate,
    CouponRule,
    DiscountRule,
    EvalContext,
    EvaluationResult,
    LineAllocation,
} from './types';

/**
 * The discount engine: pure functions, no database, no clock, no randomness.
 * Rules are in docs/orders/discounts-design.md. All amounts are integer minor units.
 */

const DAY_MS = 86_400_000;

function matchesTarget(line: CartLine, kind: string, ref: string): boolean {
    switch (kind) {
        case 'PRODUCT': return line.productId === ref;
        case 'COLLECTION': return line.collectionId === ref;
        case 'ARTIST': return line.artistId === ref;
        case 'CATEGORY': return (line.category ?? '').toLowerCase() === ref.toLowerCase();
        default: return false;
    }
}

function isExcluded(rule: DiscountRule, line: CartLine): boolean {
    return rule.targets.some((t) => t.mode === 'EXCLUDE' && matchesTarget(line, t.kind, t.targetRef));
}

/**
 * The lines a discount may touch. ORDER scope: every line (an excluded line makes
 * the code unusable, see validate). PRODUCT scope: lines matching an INCLUDE target
 * (all lines when there is none), minus excluded ones.
 */
export function eligibleLines(rule: DiscountRule, lines: CartLine[]): CartLine[] {
    if (rule.scope === 'ORDER') return lines;
    const includes = rule.targets.filter((t) => t.mode === 'INCLUDE');
    return lines.filter((line) => {
        if (isExcluded(rule, line)) return false;
        return includes.length === 0 || includes.some((t) => matchesTarget(line, t.kind, t.targetRef));
    });
}

/**
 * Checks, in the documented order, and throws the first failure.
 * `coupon` is null for an automatic discount (code-only checks are skipped).
 */
export function validate(
    ctx: EvalContext,
    rule: DiscountRule,
    coupon: CouponRule | null,
): void {
    if (coupon) {
        // Unknown, and assigned to someone else: the same answer, so a restricted code is not revealed.
        if (coupon.assignedUserId && coupon.assignedUserId !== ctx.buyerId) {
            throw new CouponRejected(E.INVALID_COUPON);
        }
    }
    const startsAt = rule.startsAt;
    if (startsAt && ctx.now < startsAt) throw new CouponRejected(E.COUPON_NOT_STARTED);
    if ((rule.endsAt && ctx.now >= rule.endsAt) || (coupon?.expiresAt && ctx.now >= coupon.expiresAt)) {
        throw new CouponRejected(E.COUPON_EXPIRED);
    }
    if (rule.status !== 'ACTIVE' || (coupon && !coupon.isActive)) throw new CouponRejected(E.COUPON_INACTIVE);

    if (coupon?.maxRedemptions != null && coupon.redeemedCount + coupon.reservedCount >= coupon.maxRedemptions) {
        throw new CouponRejected(E.COUPON_USAGE_LIMIT_REACHED);
    }
    if (rule.maxRedemptions != null && rule.usedCount >= rule.maxRedemptions) {
        throw new CouponRejected(E.COUPON_USAGE_LIMIT_REACHED);
    }
    if (coupon?.maxPerUser != null && coupon.usedByBuyer >= coupon.maxPerUser) {
        throw new CouponRejected(E.USER_USAGE_LIMIT_REACHED);
    }
    if (rule.maxPerUser != null && rule.usedByBuyer >= rule.maxPerUser) {
        throw new CouponRejected(E.USER_USAGE_LIMIT_REACHED);
    }

    // Market and currency before the cart checks: they depend on nothing in the cart.
    if (rule.markets.length > 0) {
        const market = rule.markets.find((m) => m.marketId === ctx.marketId);
        if (!market) throw new CouponRejected(E.MARKET_NOT_SUPPORTED);
        if (rule.type === 'FIXED_AMOUNT' && (market.fixedMinor == null || market.currency !== ctx.currency)) {
            throw new CouponRejected(E.CURRENCY_MISMATCH);
        }
    } else if (rule.type === 'FIXED_AMOUNT') {
        // A fixed amount has no meaning without a per-market amount.
        throw new CouponRejected(E.MARKET_NOT_SUPPORTED);
    }

    if (rule.scope === 'ORDER' && ctx.lines.some((l) => isExcluded(rule, l))) {
        throw new CouponRejected(E.EXCLUDED_PRODUCT_IN_CART);
    }
    const eligible = eligibleLines(rule, ctx.lines);
    if (eligible.length === 0) throw new CouponRejected(E.PRODUCT_NOT_ELIGIBLE);

    const eligibleSubtotal = eligible.reduce((s, l) => s + l.subtotalMinor, 0);
    if (rule.minOrderMinor != null && eligibleSubtotal < rule.minOrderMinor) {
        throw new CouponRejected(E.MINIMUM_ORDER_NOT_MET, { minimumMinor: rule.minOrderMinor });
    }

    if (rule.firstOrderOnly && ctx.buyer.paidOrderCount > 0) throw new CouponRejected(E.FIRST_ORDER_ONLY);
    if (rule.newUserOnly) {
        const age = ctx.now.getTime() - ctx.buyer.accountCreatedAt.getTime();
        if (age > rule.newUserWindowDays * DAY_MS) throw new CouponRejected(E.NEW_USER_ONLY);
    }
}

interface LineState {
    baseLeft: number;
    shipLeft: number;
}

/** What one discount takes off, given what earlier discounts already took. */
function calculate(
    ctx: EvalContext,
    rule: DiscountRule,
    state: Map<string, LineState>,
): { amountMinor: number; shippingMinor: number; lines: LineAllocation[]; appliedValue: number | null } {
    const eligible = eligibleLines(rule, ctx.lines);
    const lines: LineAllocation[] = eligible.map((l) => ({ lineId: l.lineId, amountMinor: 0, shippingMinor: 0 }));

    if (rule.type === 'FREE_SHIPPING') {
        eligible.forEach((l, i) => { lines[i]!.shippingMinor = state.get(l.lineId)?.shipLeft ?? 0; });
        const total = lines.reduce((s, l) => s + l.shippingMinor, 0);
        return { amountMinor: 0, shippingMinor: total, lines, appliedValue: null };
    }

    const baseLeft = eligible.map((l) => state.get(l.lineId)?.baseLeft ?? 0);
    const base = baseLeft.reduce((a, b) => a + b, 0);
    let amount: number;
    let appliedValue: number | null;
    if (rule.type === 'PERCENTAGE') {
        appliedValue = rule.percentBps ?? 0;
        // Sequential: on the remaining base, so two 10% give 19% not 20%.
        amount = percentOf(base, appliedValue);
    } else {
        const market = rule.markets.find((m) => m.marketId === ctx.marketId);
        appliedValue = market?.fixedMinor ?? 0;
        amount = appliedValue;
    }
    if (rule.maxDiscountMinor != null) amount = Math.min(amount, rule.maxDiscountMinor);
    amount = Math.min(amount, base);

    const shares = allocate(amount, baseLeft);
    shares.forEach((s, i) => { lines[i]!.amountMinor = s; });
    return { amountMinor: amount, shippingMinor: 0, lines, appliedValue };
}

function applyOne(
    ctx: EvalContext,
    cand: Candidate,
    state: Map<string, LineState>,
): AppliedDiscount {
    const { rule, coupon } = cand;
    const res = calculate(ctx, rule, state);
    for (const l of res.lines) {
        const s = state.get(l.lineId)!;
        s.baseLeft -= l.amountMinor;
        s.shipLeft -= l.shippingMinor;
    }
    return {
        discountId: rule.id,
        campaignKey: rule.campaignKey,
        couponId: coupon?.id ?? null,
        couponCode: coupon?.code ?? null,
        type: rule.type,
        appliedValue: res.appliedValue,
        amountMinor: res.amountMinor + res.shippingMinor,
        shippingAmountMinor: res.shippingMinor,
        lines: res.lines.filter((l) => l.amountMinor > 0 || l.shippingMinor > 0),
    };
}

/**
 * Evaluates a cart against an optional coupon and the automatic discounts.
 *
 * Policy (docs/orders/discounts-design.md, Q1): at most one coupon code per order. A
 * code whose discount is not `combinable` stands alone. A combinable code also takes
 * every combinable automatic discount. With no code, automatic discounts apply by
 * priority: a non-combinable one on its own, combinable ones together.
 *
 * A bad coupon throws CouponRejected; an automatic discount that does not qualify is
 * skipped quietly. Discounts apply in priority order, each on what the previous left.
 */
export function evaluate(
    ctx: EvalContext,
    input: { coupon: Candidate | null; automatic: Candidate[] },
): EvaluationResult {
    const skipped: { discountId: string; reason: string }[] = [];
    const state = new Map<string, LineState>(
        ctx.lines.map((l) => [l.lineId, { baseLeft: l.subtotalMinor, shipLeft: l.shippingMinor }]),
    );

    const queue: Candidate[] = [];
    const eligibleAuto: Candidate[] = [];
    for (const cand of input.automatic) {
        try {
            validate(ctx, cand.rule, null);
            eligibleAuto.push(cand);
        } catch (error) {
            if (!(error instanceof CouponRejected)) throw error;
            skipped.push({ discountId: cand.rule.id, reason: error.code });
        }
    }
    eligibleAuto.sort((a, b) => b.rule.priority - a.rule.priority);

    if (input.coupon) {
        validate(ctx, input.coupon.rule, input.coupon.coupon);
        queue.push(input.coupon);
        if (input.coupon.rule.combinable) {
            for (const cand of eligibleAuto) {
                if (cand.rule.combinable) queue.push(cand);
                else skipped.push({ discountId: cand.rule.id, reason: E.COUPON_NOT_COMBINABLE });
            }
        } else {
            for (const cand of eligibleAuto) skipped.push({ discountId: cand.rule.id, reason: E.COUPON_NOT_COMBINABLE });
        }
    } else {
        const [top, ...rest] = eligibleAuto;
        if (top) {
            queue.push(top);
            if (top.rule.combinable) {
                for (const cand of rest) {
                    if (cand.rule.combinable) queue.push(cand);
                    else skipped.push({ discountId: cand.rule.id, reason: E.COUPON_NOT_COMBINABLE });
                }
            } else {
                for (const cand of rest) skipped.push({ discountId: cand.rule.id, reason: E.COUPON_NOT_COMBINABLE });
            }
        }
    }

    // Priority order; the coupon wins ties (it is first in the queue and the sort is stable).
    queue.sort((a, b) => b.rule.priority - a.rule.priority);

    const applied: AppliedDiscount[] = [];
    for (const cand of queue) {
        const one = applyOne(ctx, cand, state);
        if (one.amountMinor > 0) applied.push(one);
        else skipped.push({ discountId: cand.rule.id, reason: 'NO_DISCOUNT' });
    }

    const perLine: LineAllocation[] = ctx.lines.map((l) => ({ lineId: l.lineId, amountMinor: 0, shippingMinor: 0 }));
    for (const a of applied) {
        for (const al of a.lines) {
            const target = perLine.find((p) => p.lineId === al.lineId)!;
            target.amountMinor += al.amountMinor;
            target.shippingMinor += al.shippingMinor;
        }
    }
    return {
        applied,
        perLine,
        totalDiscountMinor: applied.reduce((s, a) => s + a.amountMinor, 0),
        totalShippingWaivedMinor: applied.reduce((s, a) => s + a.shippingAmountMinor, 0),
        skipped,
    };
}
