/** Inputs and outputs of the pure discount engine. All money is integer minor units. */

export type DiscountType = 'PERCENTAGE' | 'FIXED_AMOUNT' | 'FREE_SHIPPING';
export type DiscountScope = 'ORDER' | 'PRODUCT';
export type DiscountStatus = 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
export type TargetKind = 'PRODUCT' | 'COLLECTION' | 'ARTIST' | 'CATEGORY';

export interface DiscountTargetRule {
    kind: TargetKind;
    mode: 'INCLUDE' | 'EXCLUDE';
    targetRef: string;
}

export interface DiscountMarketRule {
    marketId: string;
    fixedMinor: number | null;
    currency: string | null;
}

export interface DiscountRule {
    id: string;
    campaignKey: string;
    type: DiscountType;
    scope: DiscountScope;
    percentBps: number | null;
    maxDiscountMinor: number | null;
    minOrderMinor: number | null;
    status: DiscountStatus;
    startsAt: Date | null;
    endsAt: Date | null;
    firstOrderOnly: boolean;
    newUserOnly: boolean;
    newUserWindowDays: number;
    combinable: boolean;
    isAutomatic: boolean;
    priority: number;
    maxRedemptions: number | null;
    maxPerUser: number | null;
    /** Live (reserved + redeemed) uses of this discount across all its codes. */
    usedCount: number;
    /** Live uses of this discount by the buyer. */
    usedByBuyer: number;
    targets: DiscountTargetRule[];
    /** Empty = every market. */
    markets: DiscountMarketRule[];
}

export interface CouponRule {
    id: string;
    code: string;
    isActive: boolean;
    maxRedemptions: number | null;
    maxPerUser: number | null;
    assignedUserId: string | null;
    expiresAt: Date | null;
    redeemedCount: number;
    reservedCount: number;
    /** Live uses of this code by the buyer. */
    usedByBuyer: number;
}

export interface CartLine {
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

export interface BuyerFacts {
    /** Orders already paid by this buyer. */
    paidOrderCount: number;
    accountCreatedAt: Date;
}

export interface EvalContext {
    now: Date;
    buyerId: string;
    marketId: string;
    currency: string;
    lines: CartLine[];
    buyer: BuyerFacts;
}

export interface LineAllocation {
    lineId: string;
    /** Off the line's subtotal (not shipping). */
    amountMinor: number;
    /** Shipping waived on the line (FREE_SHIPPING). */
    shippingMinor: number;
}

export interface AppliedDiscount {
    discountId: string;
    campaignKey: string;
    couponId: string | null;
    couponCode: string | null;
    type: DiscountType;
    /** bps for PERCENTAGE, fixed minor for FIXED_AMOUNT, null for FREE_SHIPPING. */
    appliedValue: number | null;
    /** Total taken off (subtotal part + shipping part). */
    amountMinor: number;
    shippingAmountMinor: number;
    lines: LineAllocation[];
}

export interface EvaluationResult {
    applied: AppliedDiscount[];
    /** Per line, summed over every applied discount. */
    perLine: LineAllocation[];
    totalDiscountMinor: number;
    totalShippingWaivedMinor: number;
    /** Automatic discounts that could not apply, with the reason (for the admin, not the buyer). */
    skipped: { discountId: string; reason: string }[];
}

export interface Candidate {
    rule: DiscountRule;
    coupon: CouponRule | null;
}
