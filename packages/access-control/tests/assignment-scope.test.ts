import { describe, expect, it, jest } from '@jest/globals';
import { RoleScopeType } from '@hitbox/database';
import { ACCESS_CONTROL_ERROR_CODES } from '../src/constants/access-control.constant';
import { allowedScopesFor, defaultScopeFor } from '../src/domain/persona-scope';
import { RoleAssignmentService } from '../src/service/role-assignment.service';
import { StaffInvitationService } from '../src/service/staff-invitation.service';

/**
 * Direct role assignment ("Manage roles" drawer) must follow the same scope
 * rules as invitations, decided by the role's persona family:
 *
 * - brand_artist → ORGANIZATION only (OWN corrected, GLOBAL refused, solo org
 *   when none is named);
 * - end_user / vendor → OWN only;
 * - HitBox staff → unchanged.
 */

const ORG = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'user-1';
const GRANTER = 'admin-1';

function role(name: string, entityGroup: string) {
    return {
        id: `role-${name}`,
        name,
        displayName: name,
        entityGroup,
        domain: 'BUSINESS',
        isActive: true,
        isSystem: true,
        rolePermissions: [],
    };
}

const ARTIST = role('ARTIST', 'brand_artist');
const BRAND_ADMIN = role('BRAND_ADMIN', 'brand_artist');
const COLLECTOR = role('COLLECTOR', 'end_user');
const VENDOR = role('VENDOR_PARTNER', 'vendor');
const STAFF = role('HITBOX_SUPPORT', 'hitbox_seller_org');

function build(target: ReturnType<typeof role>, options: { existing?: boolean } = {}) {
    const assignments = {
        findLive: jest.fn(async () => (options.existing ? { id: 'assignment-old' } : null)),
        create: jest.fn(async (input: Record<string, unknown>) => ({
            id: 'assignment-new',
            ...input,
            role: target,
            grantedAt: new Date('2026-12-16T00:00:00Z'),
            revokedAt: null,
        })),
        findByUserId: jest.fn(async () => []),
        revoke: jest.fn(),
    };
    const soloOrganizations = {
        ensureForArtist: jest.fn(async () => ({ id: 'org-solo-1', name: 'Nova' })),
    };
    const users = {
        findContactById: jest.fn(async () => ({ email: 'Nova@Example.com', fullName: 'Nova' })),
    };
    const deps = {
        assignments,
        roles: { findById: jest.fn(async () => target) },
        eventBus: { publish: jest.fn(async () => undefined), subscribe: jest.fn() },
        cache: { invalidateUser: jest.fn(async () => undefined) },
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
        soloOrganizations,
        users,
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service = new RoleAssignmentService(deps as any);
    const assign = (dto: { scopeType?: RoleScopeType; organizationId?: string }) =>
        service.assign({ userId: USER_ID, dto: { roleId: target.id, ...dto }, grantedById: GRANTER });
    return { assign, deps };
}

async function expectScopeRefused(promise: Promise<unknown>) {
    await expect(promise).rejects.toMatchObject({
        statusCode: 400,
        code: ACCESS_CONTROL_ERROR_CODES.SCOPE_NOT_ALLOWED,
    });
}

describe('the rule, in one place', () => {
    it('lists the scopes each persona family accepts', () => {
        expect(allowedScopesFor('brand_artist')).toEqual([RoleScopeType.ORGANIZATION]);
        expect(allowedScopesFor('end_user')).toEqual([RoleScopeType.OWN]);
        expect(allowedScopesFor('vendor')).toEqual([RoleScopeType.OWN]);
        expect(allowedScopesFor('hitbox_seller_org')).toEqual(
            expect.arrayContaining([RoleScopeType.GLOBAL, RoleScopeType.ORGANIZATION, RoleScopeType.OWN]),
        );
        expect(defaultScopeFor('brand_artist')).toBe(RoleScopeType.ORGANIZATION);
        expect(defaultScopeFor('hitbox_seller_org')).toBe(RoleScopeType.GLOBAL);
    });

    it('uses the code ACCESS_CONTROL_SCOPE_NOT_ALLOWED', () => {
        expect(ACCESS_CONTROL_ERROR_CODES.SCOPE_NOT_ALLOWED).toBe('ACCESS_CONTROL_SCOPE_NOT_ALLOWED');
    });
});

describe('direct assignment of an artist role', () => {
    it('scope omitted, organization given → ORGANIZATION on that organization', async () => {
        const { assign, deps } = build(ARTIST);
        const result = await assign({ organizationId: ORG });

        expect(result.scopeType).toBe(RoleScopeType.ORGANIZATION);
        expect(result.organizationId).toBe(ORG);
        expect(deps.soloOrganizations.ensureForArtist).not.toHaveBeenCalled();
    });

    it('scope OWN, organization given → stored as ORGANIZATION on that organization', async () => {
        const { assign, deps } = build(ARTIST);
        await assign({ scopeType: RoleScopeType.OWN, organizationId: ORG });

        expect(deps.assignments.create).toHaveBeenCalledWith(
            expect.objectContaining({ scopeType: RoleScopeType.ORGANIZATION, scopeId: ORG }),
        );
    });

    it('no organization → solo ARTIST_INDIVIDUAL organization, ORGANIZATION scope', async () => {
        const { assign, deps } = build(ARTIST);
        await assign({ scopeType: RoleScopeType.OWN });

        expect(deps.users.findContactById).toHaveBeenCalledWith(USER_ID);
        expect(deps.soloOrganizations.ensureForArtist).toHaveBeenCalledWith({
            name: 'Nova',
            email: 'nova@example.com',
        });
        expect(deps.assignments.create).toHaveBeenCalledWith(
            expect.objectContaining({ scopeType: RoleScopeType.ORGANIZATION, scopeId: 'org-solo-1' }),
        );
    });

    it('scope GLOBAL → 400 ACCESS_CONTROL_SCOPE_NOT_ALLOWED and nothing written', async () => {
        const { assign, deps } = build(ARTIST);
        await expectScopeRefused(assign({ scopeType: RoleScopeType.GLOBAL }));
        await expect(assign({ scopeType: RoleScopeType.GLOBAL })).rejects.toThrow(
            'ARTIST cannot be assigned at GLOBAL scope.',
        );

        expect(deps.assignments.create).not.toHaveBeenCalled();
        expect(deps.soloOrganizations.ensureForArtist).not.toHaveBeenCalled();
        expect(deps.cache.invalidateUser).not.toHaveBeenCalled();
        expect(deps.eventBus.publish).not.toHaveBeenCalled();
    });

    it('GLOBAL with an organization is still refused, not downgraded', async () => {
        const { assign, deps } = build(ARTIST);
        await expectScopeRefused(assign({ scopeType: RoleScopeType.GLOBAL, organizationId: ORG }));
        expect(deps.assignments.create).not.toHaveBeenCalled();
    });

    it('the duplicate check uses the corrected scope', async () => {
        const { assign, deps } = build(ARTIST, { existing: true });
        await expect(assign({ scopeType: RoleScopeType.OWN, organizationId: ORG })).rejects.toMatchObject({
            code: ACCESS_CONTROL_ERROR_CODES.ASSIGNMENT_EXISTS,
        });

        expect(deps.assignments.findLive).toHaveBeenCalledWith({
            userId: USER_ID,
            roleId: ARTIST.id,
            scopeType: RoleScopeType.ORGANIZATION,
            scopeId: ORG,
        });
        expect(deps.assignments.create).not.toHaveBeenCalled();
    });
});

describe.each([
    ['end_user', COLLECTOR],
    ['vendor', VENDOR],
])('direct assignment of a %s role', (_family, target) => {
    it.each([RoleScopeType.GLOBAL, RoleScopeType.ORGANIZATION])('refuses %s with 400', async (scopeType) => {
        const { assign, deps } = build(target);
        await expectScopeRefused(
            assign({
                scopeType,
                ...(scopeType === RoleScopeType.ORGANIZATION ? { organizationId: ORG } : {}),
            }),
        );
        expect(deps.assignments.create).not.toHaveBeenCalled();
    });

    it('accepts OWN', async () => {
        const { assign } = build(target);
        const result = await assign({ scopeType: RoleScopeType.OWN });
        expect(result.scopeType).toBe(RoleScopeType.OWN);
        expect(result.organizationId).toBeNull();
    });

    it('defaults to OWN when no scope is sent', async () => {
        const { assign } = build(target);
        const result = await assign({});
        expect(result.scopeType).toBe(RoleScopeType.OWN);
    });
});

describe('roles whose rules are unchanged', () => {
    it('a HitBox staff role at GLOBAL', async () => {
        const { assign } = build(STAFF);
        const result = await assign({ scopeType: RoleScopeType.GLOBAL });
        expect(result.scopeType).toBe(RoleScopeType.GLOBAL);
        expect(result.organizationId).toBeNull();
    });

    it('a HitBox staff role with no scope still defaults to GLOBAL', async () => {
        const { assign } = build(STAFF);
        expect((await assign({})).scopeType).toBe(RoleScopeType.GLOBAL);
    });

    it('a HitBox staff role at ORGANIZATION', async () => {
        const { assign } = build(STAFF);
        const result = await assign({ scopeType: RoleScopeType.ORGANIZATION, organizationId: ORG });
        expect(result.scopeType).toBe(RoleScopeType.ORGANIZATION);
        expect(result.organizationId).toBe(ORG);
    });

    it('a brand role at ORGANIZATION', async () => {
        const { assign, deps } = build(BRAND_ADMIN);
        const result = await assign({ scopeType: RoleScopeType.ORGANIZATION, organizationId: ORG });
        expect(result.scopeType).toBe(RoleScopeType.ORGANIZATION);
        expect(result.organizationId).toBe(ORG);
        expect(deps.soloOrganizations.ensureForArtist).not.toHaveBeenCalled();
    });

    it('an organization sent with a non-organization scope is refused, not dropped', async () => {
        const { assign } = build(STAFF);
        await expectScopeRefused(assign({ scopeType: RoleScopeType.GLOBAL, organizationId: ORG }));
    });
});

describe('invitations share the rule', () => {
    function buildInvite(target: ReturnType<typeof role>) {
        const deps = {
            invitations: {
                createPending: jest.fn(),
                findLiveFor: jest.fn(async () => null),
            },
            roles: { findById: jest.fn(async () => target) },
            assignments: { assign: jest.fn() },
            identity: { sendInvitation: jest.fn(), revokeInvitation: jest.fn() },
            users: { findActiveByEmail: jest.fn(async () => null) },
            soloOrganizations: { ensureForArtist: jest.fn(async () => ({ id: 'org-solo-1', name: 'Nova' })) },
            eventBus: { publish: jest.fn(async () => undefined), subscribe: jest.fn() },
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
            ttlHours: 72,
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const service = new StaffInvitationService(deps as any);
        const invite = (dto: { scopeType?: RoleScopeType; organizationId?: string }) =>
            service.invite({
                dto: { email: 'nova@example.com', roleId: target.id, ...dto },
                invitedById: GRANTER,
                inviterPermissions: [],
            });
        return { invite, deps };
    }

    it('an artist role at GLOBAL → 400 and no invitation written', async () => {
        const { invite, deps } = buildInvite(ARTIST);
        await expectScopeRefused(invite({ scopeType: RoleScopeType.GLOBAL }));
        expect(deps.invitations.createPending).not.toHaveBeenCalled();
        expect(deps.soloOrganizations.ensureForArtist).not.toHaveBeenCalled();
    });

    it.each([
        ['end_user', COLLECTOR],
        ['vendor', VENDOR],
    ])('a %s role at GLOBAL → 400', async (_family, target) => {
        const { invite, deps } = buildInvite(target);
        await expectScopeRefused(invite({ scopeType: RoleScopeType.GLOBAL }));
        expect(deps.invitations.createPending).not.toHaveBeenCalled();
    });

    it('an artist at OWN with an organization is invited to that organization', async () => {
        const { invite, deps } = buildInvite(ARTIST);
        deps.invitations.createPending.mockImplementation(async () => {
            throw new Error('stop after scope');
        });
        await expect(invite({ scopeType: RoleScopeType.OWN, organizationId: ORG })).rejects.toThrow(
            'stop after scope',
        );
        expect(deps.invitations.createPending).toHaveBeenCalledWith(
            expect.objectContaining({ scopeType: RoleScopeType.ORGANIZATION, scopeId: ORG }),
        );
        expect(deps.soloOrganizations.ensureForArtist).not.toHaveBeenCalled();
    });
});
