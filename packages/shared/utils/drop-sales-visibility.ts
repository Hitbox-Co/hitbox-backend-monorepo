/**
 * May this caller see how a drop is selling, and what it has earned?
 *
 * Holding `drop:*` is not enough. A Drop Manager runs every drop and holds
 * neither an order nor a payment grant, so a response about a drop must not
 * carry its orders or its money. docs/authorization/drop-sales-visibility.md.
 *
 * Answered from permission keys, never a role name. Pure string logic, which is
 * why it lives in shared: products (drop detail) and dashboard (inventory
 * preview) ask the same question and must give the same answer.
 */

const READS = new Set(['read', 'manage']);

/**
 * Orders, reservations, resale listings and wishlists of a drop.
 *
 *   - `order:read` wider than `:own`. Every buyer account holds
 *     `order:read:own`, which is about their own purchases and says nothing
 *     about a drop's sales; or
 *   - `reports-dashboards:read:own`, "view your own performance and revenue":
 *     an artist, on the drops the route already confines them to.
 */
export function canSeeDropSales(permissionKeys: readonly string[]): boolean {
    return permissionKeys.some((key) => {
        const [resource, action, scope] = key.split(':');
        if (!action || !scope || !READS.has(action)) return false;
        if (resource === 'order') return scope !== 'own';
        return resource === 'reports-dashboards' && scope === 'own';
    });
}

/** Money earned by a drop: any `payment-royalty:read`, the dashboard's rule for every figure. */
export function canSeeDropRevenue(permissionKeys: readonly string[]): boolean {
    return permissionKeys.some((key) => {
        const [resource, action, scope] = key.split(':');
        return resource === 'payment-royalty' && !!scope && READS.has(action ?? '');
    });
}
