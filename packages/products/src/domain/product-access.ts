import { isClaimBlind } from '@hitbox/shared';

/**
 * How much of the admin product detail (`GET /admin/products/:id`) the caller
 * may see, decided from their grants alone — never a role name.
 *
 * Two questions are asked:
 *   - May this caller learn whether units are claimed? An artist (any
 *     `brand-artist-record:*:own` grant, no `drop:*:global`) may not
 *     (`isClaimBlind`, @hitbox/shared).
 *   - May this caller see the drop's commerce data? Only when the grant that
 *     let them through the route is at FULL visibility. A masked drop reader
 *     (`drop:read:masked`, the Content Manager) gets the catalog record and
 *     content without sales, stock, supplier or pricing data.
 *     docs/authorization/masked-drop-read.md.
 */
export interface ProductDetailAccess {
    /** False for a claim-blind caller: no claim counts, owners or claim filter. */
    claimVisible: boolean;
    /**
     * False for a masked reader: `complianceStatus`, `purchaseLimit`,
     * `oddsDisclosureRef`, `price`, `boxes` and the sales/stock figures in
     * `performance` are omitted (absent, not null). `totalSupply` and
     * `performance.skuTotal` stay: exclusive content picks units by serial
     * number 1…totalSupply.
     */
    commerceVisible: boolean;
}

/** The caller as the access-control guard describes them; only the keys are read. */
export interface ProductsPrincipal {
    permissions: readonly string[];
}

/** The resource of PRODUCT_READ_CAPABILITY (`drop:read`). */
const DROP_RESOURCE = 'drop';

/**
 * @param matchedVisibility The visibility of the grant the route guard matched
 *   (`req.authz.visibility`). Undefined — no guard ran, as for an in-process
 *   caller — means full access, as before.
 */
export function buildProductDetailAccess(
    permissionKeys: readonly string[],
    matchedVisibility?: string,
): ProductDetailAccess {
    return {
        claimVisible: !isClaimBlind(permissionKeys, DROP_RESOURCE),
        commerceVisible: matchedVisibility === undefined || matchedVisibility === 'FULL',
    };
}

/** Staff view, for in-process callers that act on no one's behalf (and tests). */
export const FULL_PRODUCT_DETAIL_ACCESS: ProductDetailAccess = {
    claimVisible: true,
    commerceVisible: true,
};
