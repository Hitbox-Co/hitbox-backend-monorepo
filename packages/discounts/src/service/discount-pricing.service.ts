import { AppError } from '@hitbox/shared';
import type { Prisma } from '@hitbox/database';
import { evaluate } from '../domain/engine';
import { CouponRejected } from '../domain/errors';
import type { AppliedDiscount, CartLine, Candidate, EvalContext, EvaluationResult } from '../domain/types';
import type { DiscountRepository } from '../repository/discount.repository';

/** The shape orders hands us for each basket line (matches IDiscountPricing in @hitbox/orders). */
export interface PricingLine {
    lineId: string;
    productId: string;
    collectionId: string | null;
    artistId: string | null;
    category: string | null;
    quantity: number;
    unitMinor: number;
    subtotalMinor: number;
    shippingMinor: number;
}

export interface PricingQuote {
    totalMinor: number;
    shippingWaivedMinor: number;
    perLine: { lineId: string; amountMinor: number; shippingMinor: number }[];
    plan: unknown;
}

interface Plan {
    applied: AppliedDiscount[];
}

/** Maps a rejected coupon to an HTTP error the apps can switch on. */
export function couponError(error: CouponRejected): AppError {
    return AppError.badRequest(error.message, error.code, error.details);
}

/**
 * Prices a basket for the order module and runs the coupon lifecycle in its transactions.
 * Structurally implements the orders module's IDiscountPricing port.
 */
export class DiscountPricingService {
    constructor(private readonly repo: DiscountRepository) { }

    /** Evaluates a cart. Throws an AppError (coupon code in `code`) when the entered coupon is not valid. */
    async evaluateCart(input: {
        buyerId: string;
        marketId: string;
        currency: string;
        couponCode: string | null;
        lines: CartLine[];
        now: Date;
    }): Promise<EvaluationResult> {
        const buyer = await this.repo.buyerFacts(input.buyerId);
        const ctx: EvalContext = {
            now: input.now,
            buyerId: input.buyerId,
            marketId: input.marketId,
            currency: input.currency,
            lines: input.lines,
            buyer,
        };

        let couponCandidate: Candidate | null = null;
        if (input.couponCode) {
            const coupon = await this.repo.findCouponByCode(input.couponCode);
            if (!coupon) throw couponError(new CouponRejected('INVALID_COUPON'));
            couponCandidate = {
                rule: await this.repo.toRule(this.repo.client, coupon.discount, input.buyerId),
                coupon: await this.repo.toCouponRule(this.repo.client, coupon, input.buyerId, input.now),
            };
        }
        const automaticRows = await this.repo.listAutomatic();
        const automatic: Candidate[] = [];
        for (const row of automaticRows) {
            // The code's own discount is not applied twice if it is also automatic.
            if (couponCandidate && couponCandidate.rule.id === row.id) continue;
            automatic.push({ rule: await this.repo.toRule(this.repo.client, row, input.buyerId), coupon: null });
        }
        try {
            return evaluate(ctx, { coupon: couponCandidate, automatic });
        } catch (error) {
            if (error instanceof CouponRejected) throw couponError(error);
            throw error;
        }
    }

    /**
     * Read-only preview for the checkout quote (matches payments' IDiscountPreview). Targeting facts
     * are looked up here, so the caller only needs drop ids and amounts.
     */
    async preview(input: {
        buyerId: string;
        marketId: string;
        currency: string;
        couponCode: string | null;
        lines: { lineKey: string; productId: string; quantity: number; unitMinor: number; subtotalMinor: number; shippingMinor: number }[];
    }) {
        const facts = await this.repo.dropFacts([...new Set(input.lines.map((l) => l.productId))]);
        const lines: CartLine[] = input.lines.map((l) => ({
            lineId: l.lineKey,
            productId: l.productId,
            collectionId: facts.get(l.productId)?.collectionId ?? null,
            artistId: facts.get(l.productId)?.artistId ?? null,
            category: facts.get(l.productId)?.category ?? null,
            quantity: l.quantity,
            unitMinor: l.unitMinor,
            subtotalMinor: l.subtotalMinor,
            shippingMinor: l.shippingMinor,
        }));
        const result = await this.evaluateCart({
            buyerId: input.buyerId, marketId: input.marketId, currency: input.currency,
            couponCode: input.couponCode, lines, now: new Date(),
        });
        return {
            totalMinor: result.totalDiscountMinor - result.totalShippingWaivedMinor,
            shippingWaivedMinor: result.totalShippingWaivedMinor,
            perLine: result.perLine.map((l) => ({ lineKey: l.lineId, amountMinor: l.amountMinor, shippingMinor: l.shippingMinor })),
            applied: result.applied.map((a) => ({
                campaignKey: a.campaignKey, couponCode: a.couponCode, type: a.type, amountMinor: a.amountMinor,
            })),
        };
    }

    // ── IDiscountPricing ────────────────────────────────────────────────────

    async quote(input: {
        buyerId: string;
        marketId: string;
        currency: string;
        couponCode: string | null;
        lines: PricingLine[];
        now: Date;
    }): Promise<PricingQuote> {
        const result = await this.evaluateCart(input);
        return {
            totalMinor: result.totalDiscountMinor - result.totalShippingWaivedMinor,
            shippingWaivedMinor: result.totalShippingWaivedMinor,
            perLine: result.perLine,
            plan: { applied: result.applied } satisfies Plan,
        };
    }

    async reserve(
        tx: Prisma.TransactionClient,
        input: { orderId: string; buyerId: string; currency: string; quote: PricingQuote; expiresAt: Date; now: Date },
    ): Promise<void> {
        const plan = input.quote.plan as Plan;
        await this.repo.reserve(
            tx,
            { orderId: input.orderId, buyerId: input.buyerId, currency: input.currency, applied: plan.applied, expiresAt: input.expiresAt, now: input.now },
            (code) => {
                throw couponError(new CouponRejected(code));
            },
        );
    }

    async redeem(tx: Prisma.TransactionClient, orderId: string, now: Date): Promise<void> {
        await this.repo.redeem(tx, orderId, now);
    }

    async release(tx: Prisma.TransactionClient, orderId: string, reason: string, now: Date): Promise<void> {
        await this.repo.release(tx, orderId, reason, now);
    }
}
