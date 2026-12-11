import { isClaimBlind } from '@hitbox/shared';

/**
 * How much of the admin product detail (`GET /admin/products/:id`) the caller
 * may see, decided from their permission keys alone.
 *
 * Only one question is asked today: may this caller learn whether units are
 * claimed? An artist (any `brand-artist-record:*:own` grant, no `drop:*:global`)
 * may not — see docs/finance/artist-payouts-and-claim-visibility.md. Staff and
 * brand admins see what they always have.
 */
export interface ProductDetailAccess {
    /** False for a claim-blind caller: no claim counts, owners or claim filter. */
    claimVisible: boolean;
}

/** The caller as the access-control guard describes them; only the keys are read. */
export interface ProductsPrincipal {
    permissions: readonly string[];
}

/** The resource of PRODUCT_READ_CAPABILITY (`drop:read`). */
const DROP_RESOURCE = 'drop';

export function buildProductDetailAccess(permissionKeys: readonly string[]): ProductDetailAccess {
    return { claimVisible: !isClaimBlind(permissionKeys, DROP_RESOURCE) };
}

/** Staff view, for in-process callers that act on no one's behalf (and tests). */
export const FULL_PRODUCT_DETAIL_ACCESS: ProductDetailAccess = { claimVisible: true };
