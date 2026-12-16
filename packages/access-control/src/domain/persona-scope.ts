import { RoleScopeType } from '@hitbox/database';
import { AppError } from '@hitbox/shared';
import { ACCESS_CONTROL_ERROR_CODES } from '../constants/access-control.constant';
import type { ISoloOrganizations } from './interfaces/solo-organizations.interface';

/**
 * Which scopes a role may be held at, by persona family (`Role.entityGroup`).
 *
 * The one place this rule lives. Direct assignment (`RoleAssignmentService`)
 * and invitations (`StaffInvitationService`) both resolve scope through
 * `resolveAssignmentScope` below, so the two paths cannot drift apart again —
 * which is how an artist came to be assignable at OWN scope (empty dashboard,
 * no error) or at GLOBAL scope (every organization's data).
 *
 * | Family              | Allowed scopes        | Default      |
 * |---------------------|-----------------------|--------------|
 * | `brand_artist`      | ORGANIZATION          | ORGANIZATION |
 * | `end_user`          | OWN                   | OWN          |
 * | `vendor`            | OWN                   | OWN          |
 * | `hitbox_seller_org` | any                   | GLOBAL       |
 * | anything else       | any                   | GLOBAL       |
 */
const ALLOWED_SCOPES: Readonly<Record<string, readonly RoleScopeType[]>> = {
    brand_artist: [RoleScopeType.ORGANIZATION],
    end_user: [RoleScopeType.OWN],
    vendor: [RoleScopeType.OWN],
};

/** Every scope, for families with no restriction (HitBox staff). */
const ANY_SCOPE: readonly RoleScopeType[] = [
    RoleScopeType.GLOBAL,
    RoleScopeType.ORGANIZATION,
    RoleScopeType.OWN,
];

/**
 * Roles that belong to a brand or an artist. Their capabilities are
 * organization-scoped, so an assignment must always name one — see
 * `ISoloOrganizations` for what happens when the caller did not.
 */
export function isArtistRole(entityGroup: string): boolean {
    return entityGroup === 'brand_artist';
}

/** A role's natural assignment breadth, from its persona family. */
export function defaultScopeFor(entityGroup: string): RoleScopeType {
    switch (entityGroup) {
        case 'brand_artist':
            return RoleScopeType.ORGANIZATION;
        case 'end_user':
        case 'vendor':
            return RoleScopeType.OWN;
        default:
            return RoleScopeType.GLOBAL;
    }
}

/** The scopes a role of this persona family may be held at. */
export function allowedScopesFor(entityGroup: string): readonly RoleScopeType[] {
    return ALLOWED_SCOPES[entityGroup] ?? ANY_SCOPE;
}

/** True when an assignment of a role in this family at this scope is valid. */
export function isScopeAllowed(entityGroup: string, scopeType: RoleScopeType): boolean {
    return allowedScopesFor(entityGroup).includes(scopeType);
}

export interface ResolveAssignmentScopeInput {
    role: { name: string; entityGroup: string };
    /** What the caller asked for; undefined means "the role's default". */
    requestedScope?: RoleScopeType | undefined;
    requestedOrganizationId?: string | null | undefined;
    /**
     * Creates or finds a self-releasing artist's own organization. Absent in
     * some unit tests; then an artist with no organization is refused.
     */
    soloOrganizations?: ISoloOrganizations | undefined;
    /**
     * Who the solo organization is for. Called only when one is needed, so a
     * caller can defer a lookup until then.
     */
    soloOwner: () => Promise<{ name: string | null; email: string }>;
}

export interface ResolvedScope {
    scopeType: RoleScopeType;
    scopeId: string | null;
    /** Set when a solo organization was created or reused for this grant. */
    soloOrganization: { id: string; name: string } | null;
}

/**
 * Turns what the caller asked for into the scope the assignment is stored at.
 *
 * - **brand_artist**: always ORGANIZATION. OWN or nothing is corrected (an
 *   explicit OWN overrides a default that was already right, and honouring it
 *   produces an artist nobody can authorize). GLOBAL is refused, not
 *   downgraded: it was a deliberate choice, so the caller should see it fail.
 *   With no organization, a solo `ARTIST_INDIVIDUAL` organization is used.
 * - **end_user / vendor**: OWN only; anything else is refused.
 * - **everyone else** (HitBox staff): as requested, else the default.
 *
 * Throws `ACCESS_CONTROL_SCOPE_NOT_ALLOWED` (400) for a refused scope, and
 * `MISSING_ORG_SCOPE` (400) for an ORGANIZATION scope with no organization.
 */
export async function resolveAssignmentScope(
    input: ResolveAssignmentScopeInput,
): Promise<ResolvedScope> {
    const { role } = input;
    const requested = input.requestedScope;
    const organizationId = input.requestedOrganizationId ?? null;

    if (isArtistRole(role.entityGroup)) {
        if (requested === RoleScopeType.GLOBAL) {
            throw scopeNotAllowed(role, requested);
        }
        if (organizationId) {
            return { scopeType: RoleScopeType.ORGANIZATION, scopeId: organizationId, soloOrganization: null };
        }
        if (!input.soloOrganizations) {
            throw AppError.badRequest(
                `${role.name} is organization-scoped; an organizationId is required`,
                ACCESS_CONTROL_ERROR_CODES.MISSING_ORG_SCOPE,
            );
        }
        const owner = await input.soloOwner();
        const solo = await input.soloOrganizations.ensureForArtist(owner);
        return { scopeType: RoleScopeType.ORGANIZATION, scopeId: solo.id, soloOrganization: solo };
    }

    const scopeType = requested ?? defaultScopeFor(role.entityGroup);
    if (!isScopeAllowed(role.entityGroup, scopeType)) {
        throw scopeNotAllowed(role, scopeType);
    }

    if (scopeType === RoleScopeType.ORGANIZATION) {
        if (!organizationId) {
            throw AppError.badRequest(
                `${role.name} is organization-scoped; an organizationId is required`,
                ACCESS_CONTROL_ERROR_CODES.MISSING_ORG_SCOPE,
            );
        }
        return { scopeType, scopeId: organizationId, soloOrganization: null };
    }

    // An organization with a non-organization scope would be stored nowhere
    // and silently dropped; refuse it so the caller sees the mismatch.
    if (organizationId) {
        throw AppError.badRequest(
            `organizationId is only valid for ORGANIZATION scope, not ${scopeType}`,
            ACCESS_CONTROL_ERROR_CODES.SCOPE_NOT_ALLOWED,
            { role: role.name, scopeType },
        );
    }
    return { scopeType, scopeId: null, soloOrganization: null };
}

function scopeNotAllowed(role: { name: string; entityGroup: string }, scopeType: RoleScopeType): AppError {
    return AppError.badRequest(
        `${role.name} cannot be assigned at ${scopeType} scope.`,
        ACCESS_CONTROL_ERROR_CODES.SCOPE_NOT_ALLOWED,
        { role: role.name, scopeType, allowedScopes: allowedScopesFor(role.entityGroup) },
    );
}
