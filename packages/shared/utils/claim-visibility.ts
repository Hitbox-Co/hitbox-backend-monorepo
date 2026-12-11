/**
 * May this caller see whether collectibles are claimed?
 *
 * Product decision (see docs/finance/artist-payouts-and-claim-visibility.md):
 * an **artist** must not learn how many of their items are claimed or
 * unclaimed, from any response. Staff, brand admins and buyers keep what they
 * see today.
 *
 * Answered from permission keys, never from a role name, so it keeps working
 * when an operator defines another artist-shaped role:
 *
 *   - the artist marker is any `brand-artist-record:<action>:own` grant ("you
 *     may read your own artist record"), the same test the artist module uses
 *     to decide that a role makes someone an artist;
 *   - a caller who also holds a `:global` grant on the resource being read is
 *     platform staff for that resource and keeps the full view.
 *
 * A user who is both an artist and a brand admin in the same organization is
 * treated as an artist (claim-blind): the brand grant is organization-scoped,
 * not global.
 *
 * Pure string logic with no module knowledge, which is why it lives in shared:
 * every module that builds a response with claim data calls it from its own
 * access builder, and none of them has to import another module.
 */
export function isClaimBlind(permissionKeys: readonly string[], resource?: string): boolean {
    let artist = false;
    for (const key of permissionKeys) {
        const [keyResource, , keyScope] = key.split(':');
        if (keyResource === 'brand-artist-record' && keyScope === 'own') artist = true;
        if (resource && keyResource === resource && keyScope === 'global') return false;
    }
    return artist;
}
