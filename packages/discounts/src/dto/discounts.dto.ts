import { z } from 'zod';
import { DISCOUNTS_DEFAULT_LIMIT, DISCOUNTS_MAX_LIMIT, MAX_BULK_COUPONS } from '../constants/discounts.constant';

const uuid = z.string().uuid();
const minor = z.number().int().min(0).max(2_000_000_000);

export const idParamSchema = z.object({ id: uuid });
export const couponIdParamSchema = z.object({ couponId: uuid });

const targetSchema = z.object({
    kind: z.enum(['PRODUCT', 'COLLECTION', 'ARTIST', 'CATEGORY']),
    mode: z.enum(['INCLUDE', 'EXCLUDE']).default('INCLUDE'),
    targetRef: z.string().trim().min(1).max(200),
});

const marketSchema = z.object({
    marketId: uuid,
    /** Fixed discounts: the amount off, in minor units of the market's currency. */
    fixedMinor: minor.nullable().optional(),
    currency: z.enum(['INR', 'USD']).nullable().optional(),
});

const baseFields = {
    campaignKey: z.string().trim().min(2).max(64).regex(/^[A-Za-z0-9_-]+$/, 'Letters, digits, - and _ only.'),
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).nullable().optional(),
    type: z.enum(['PERCENTAGE', 'FIXED_AMOUNT', 'FREE_SHIPPING']),
    scope: z.enum(['ORDER', 'PRODUCT']).default('ORDER'),
    /** Basis points: 1000 = 10.00%. */
    percentBps: z.number().int().min(1).max(10_000).nullable().optional(),
    maxDiscountMinor: minor.nullable().optional(),
    minOrderMinor: minor.nullable().optional(),
    status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED']).default('DRAFT'),
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
    firstOrderOnly: z.boolean().default(false),
    newUserOnly: z.boolean().default(false),
    newUserWindowDays: z.number().int().min(1).max(3650).default(30),
    combinable: z.boolean().default(false),
    isAutomatic: z.boolean().default(false),
    priority: z.number().int().min(-1000).max(1000).default(0),
    maxRedemptions: z.number().int().min(1).nullable().optional(),
    maxPerUser: z.number().int().min(1).nullable().optional(),
    targets: z.array(targetSchema).max(200).default([]),
    markets: z.array(marketSchema).max(50).default([]),
};

/** Rules that depend on more than one field. Thrown as a message the admin screen shows. */
export function ruleProblem(d: {
    type: string;
    percentBps?: number | null | undefined;
    markets?: { fixedMinor?: number | null | undefined; currency?: string | null | undefined }[] | undefined;
    startsAt?: Date | null | undefined;
    endsAt?: Date | null | undefined;
    scope?: string | undefined;
    targets?: unknown[] | undefined;
}): string | null {
    if (d.type === 'PERCENTAGE' && !d.percentBps) return 'A percentage discount needs percentBps.';
    if (d.type === 'FIXED_AMOUNT') {
        if (!d.markets || d.markets.length === 0) return 'A fixed discount needs at least one market with an amount.';
        if (d.markets.some((m) => m.fixedMinor == null || !m.currency)) {
            return 'Every market of a fixed discount needs fixedMinor and currency.';
        }
    }
    if (d.startsAt && d.endsAt && d.endsAt <= d.startsAt) return 'endsAt must be after startsAt.';
    if (d.scope === 'PRODUCT' && (!d.targets || d.targets.length === 0)) return 'A product-scoped discount needs at least one target.';
    return null;
}

export const createDiscountSchema = z.object(baseFields);
export type CreateDiscountDto = z.infer<typeof createDiscountSchema>;

export const updateDiscountSchema = z.object({
    name: baseFields.name.optional(),
    description: baseFields.description,
    type: baseFields.type.optional(),
    scope: z.enum(['ORDER', 'PRODUCT']).optional(),
    percentBps: baseFields.percentBps,
    maxDiscountMinor: baseFields.maxDiscountMinor,
    minOrderMinor: baseFields.minOrderMinor,
    status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED']).optional(),
    startsAt: baseFields.startsAt,
    endsAt: baseFields.endsAt,
    firstOrderOnly: z.boolean().optional(),
    newUserOnly: z.boolean().optional(),
    newUserWindowDays: z.number().int().min(1).max(3650).optional(),
    combinable: z.boolean().optional(),
    isAutomatic: z.boolean().optional(),
    priority: baseFields.priority.optional(),
    maxRedemptions: baseFields.maxRedemptions,
    maxPerUser: baseFields.maxPerUser,
    /** When present, replaces the whole list. */
    targets: z.array(targetSchema).max(200).optional(),
    markets: z.array(marketSchema).max(50).optional(),
});
export type UpdateDiscountDto = z.infer<typeof updateDiscountSchema>;

export const listDiscountsQuerySchema = z.object({
    status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED']).optional(),
    q: z.string().trim().min(1).max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(DISCOUNTS_MAX_LIMIT).default(DISCOUNTS_DEFAULT_LIMIT),
});

const couponLimits = {
    maxRedemptions: z.number().int().min(1).nullable().optional(),
    maxPerUser: z.number().int().min(1).nullable().optional(),
    assignedUserId: uuid.nullable().optional(),
    /** Show the code to every buyer in the discount's markets (GET /coupons). Ignored when assigned to a user. */
    isPublic: z.boolean().optional(),
    expiresAt: z.coerce.date().nullable().optional(),
};

const codeText = z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9_-]+$/, 'Letters, digits, - and _ only.');

/** One code, a generated batch, or a pasted list: exactly one of the three. */
export const createCouponsSchema = z
    .object({
        code: codeText.optional(),
        codes: z.array(codeText).min(1).max(MAX_BULK_COUPONS).optional(),
        generate: z
            .object({
                count: z.number().int().min(1).max(MAX_BULK_COUPONS),
                prefix: z.string().trim().max(16).regex(/^[A-Za-z0-9_-]*$/).default(''),
                length: z.number().int().min(6).max(24).default(10),
            })
            .optional(),
        ...couponLimits,
    })
    .refine((d) => [d.code, d.codes, d.generate].filter(Boolean).length === 1, {
        message: 'Send exactly one of code, codes or generate.',
    });
export type CreateCouponsDto = z.infer<typeof createCouponsSchema>;

export const updateCouponSchema = z.object({
    isActive: z.boolean().optional(),
    ...couponLimits,
});
export type UpdateCouponDto = z.infer<typeof updateCouponSchema>;

export const listCouponsQuerySchema = z.object({
    q: z.string().trim().min(1).max(100).optional(),
    active: z.enum(['true', 'false']).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(DISCOUNTS_MAX_LIMIT).default(DISCOUNTS_DEFAULT_LIMIT),
});

export const listRedemptionsQuerySchema = z.object({
    status: z.enum(['RESERVED', 'REDEEMED', 'RELEASED']).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(DISCOUNTS_MAX_LIMIT).default(DISCOUNTS_DEFAULT_LIMIT),
});

export const cartCouponSchema = z.object({ code: z.string().trim().min(1).max(64) });

/** Buyer's coupon list: the market the app is shopping in. */
export const listMarketCouponsQuerySchema = z.object({ marketId: uuid });
