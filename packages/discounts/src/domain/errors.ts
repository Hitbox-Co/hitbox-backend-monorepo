/** Buyer-facing reasons a coupon is refused. Exactly the codes the apps switch on. */
export const COUPON_ERROR_CODES = {
    INVALID_COUPON: 'INVALID_COUPON',
    COUPON_NOT_STARTED: 'COUPON_NOT_STARTED',
    COUPON_EXPIRED: 'COUPON_EXPIRED',
    COUPON_INACTIVE: 'COUPON_INACTIVE',
    COUPON_USAGE_LIMIT_REACHED: 'COUPON_USAGE_LIMIT_REACHED',
    USER_USAGE_LIMIT_REACHED: 'USER_USAGE_LIMIT_REACHED',
    MINIMUM_ORDER_NOT_MET: 'MINIMUM_ORDER_NOT_MET',
    MARKET_NOT_SUPPORTED: 'MARKET_NOT_SUPPORTED',
    CURRENCY_MISMATCH: 'CURRENCY_MISMATCH',
    PRODUCT_NOT_ELIGIBLE: 'PRODUCT_NOT_ELIGIBLE',
    USER_NOT_ELIGIBLE: 'USER_NOT_ELIGIBLE',
    FIRST_ORDER_ONLY: 'FIRST_ORDER_ONLY',
    NEW_USER_ONLY: 'NEW_USER_ONLY',
    COUPON_NOT_COMBINABLE: 'COUPON_NOT_COMBINABLE',
    EXCLUDED_PRODUCT_IN_CART: 'EXCLUDED_PRODUCT_IN_CART',
} as const;

export type CouponErrorCode = (typeof COUPON_ERROR_CODES)[keyof typeof COUPON_ERROR_CODES];

export const COUPON_MESSAGES: Record<CouponErrorCode, string> = {
    INVALID_COUPON: 'This code is not valid.',
    COUPON_NOT_STARTED: 'This offer has not started yet.',
    COUPON_EXPIRED: 'This code has expired.',
    COUPON_INACTIVE: 'This code is not active right now.',
    COUPON_USAGE_LIMIT_REACHED: 'This code has been fully redeemed.',
    USER_USAGE_LIMIT_REACHED: 'You have already used this code the maximum number of times.',
    MINIMUM_ORDER_NOT_MET: 'Your order is below the minimum for this code.',
    MARKET_NOT_SUPPORTED: 'This code is not available in your region.',
    CURRENCY_MISMATCH: 'This code does not apply to this currency.',
    PRODUCT_NOT_ELIGIBLE: 'None of the items in your cart qualify for this code.',
    USER_NOT_ELIGIBLE: 'You are not eligible for this code.',
    FIRST_ORDER_ONLY: 'This code is only for your first order.',
    NEW_USER_ONLY: 'This code is only for new customers.',
    COUPON_NOT_COMBINABLE: 'This code cannot be combined with another offer.',
    EXCLUDED_PRODUCT_IN_CART: 'This code cannot be used with an item in your cart.',
};

/** Thrown by the pure engine; the HTTP layer maps it to a 4xx AppError. */
export class CouponRejected extends Error {
    constructor(
        public readonly code: CouponErrorCode,
        public readonly details?: Record<string, unknown>,
    ) {
        super(COUPON_MESSAGES[code]);
        this.name = 'CouponRejected';
    }
}
