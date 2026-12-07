export const DISCOUNTS_MODULE = 'discounts' as const;

/**
 * Staff access reuses the order capabilities (platform-wide only), like shipping setup:
 * whoever administers orders administers the offers on them. No new permission to seed.
 */
export const DISCOUNT_READ_CAPABILITY = 'order:read' as const;
export const DISCOUNT_WRITE_CAPABILITY = 'order:manage' as const;

export const DISCOUNT_ERROR_CODES = {
    NOT_FOUND: 'DISCOUNT_NOT_FOUND',
    COUPON_NOT_FOUND: 'COUPON_NOT_FOUND',
    CAMPAIGN_KEY_TAKEN: 'DISCOUNT_CAMPAIGN_KEY_TAKEN',
    CODE_TAKEN: 'COUPON_CODE_TAKEN',
    INVALID_RULE: 'DISCOUNT_INVALID_RULE',
    BULK_TOO_LARGE: 'COUPON_BULK_TOO_LARGE',
} as const;

export const DISCOUNT_AUDIT_EVENTS = {
    DISCOUNT_CREATE: 'discount.create',
    DISCOUNT_UPDATE: 'discount.update',
    DISCOUNT_ARCHIVE: 'discount.archive',
    COUPON_CREATE: 'coupon.create',
    COUPON_UPDATE: 'coupon.update',
} as const;

/** Most codes one request may create. */
export const MAX_BULK_COUPONS = 1000;

/** Rate limits for the buyer endpoints that test a code: per user and per IP, per minute. */
export const COUPON_RATE_LIMIT = { windowMs: 60_000, perUser: 10, perIp: 30 } as const;

export const DISCOUNTS_DEFAULT_LIMIT = 25;
export const DISCOUNTS_MAX_LIMIT = 100;
