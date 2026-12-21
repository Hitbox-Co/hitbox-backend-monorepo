import type { Request } from 'express';
import { AppError } from '@hitbox/shared';
import { RoleScopeType } from '@hitbox/database';
import { ACCESS_CONTROL_ERROR_CODES } from '../src/constants/access-control.constant';
import { findCatalogPermission } from '../src/domain/permission-catalog';
import { ROLE_CATALOG, findRoleDefinition } from '../src/domain/role-catalog';
import { decide } from '../src/engine/authorization-engine';
import { createRequirePermission } from '../src/middleware/require-permission.middleware';
import type { PrincipalGrant } from '../src/domain/interfaces/principal-grants.interface';
import { ORG_A, ORG_B, USER, grantsForRole, principalWith } from './helpers';

/**
 * `drop:read:masked` — the Content Manager's narrowed drop read
 * (docs/authorization/masked-drop-read.md).
 *
 * It reaches every drop, like `drop:read:global`, but at MASKED visibility.
 * Routes whose payload is commerce data pass `minVisibility: 'FULL'` and refuse
 * it; every other `drop:read` route still admits it. Every account also holds
 * BUYER_COLLECTOR (`drop:read:public`), so the principals below carry it too.
 */

const CONTENT_MANAGER = ['BUYER_COLLECTOR', 'HITBOX_CONTENT_MANAGER'];
const DROP_MANAGER = ['BUYER_COLLECTOR', 'HITBOX_DROP_MANAGER'];
const SYSTEM_ADMIN = ['BUYER_COLLECTOR', 'HITBOX_SYSTEM_ADMIN'];

function makeGuard(grants: PrincipalGrant[]) {
    return createRequirePermission({
        grants: { findGrantsByUserId: jest.fn().mockResolvedValue(grants) },
        resolvePrincipalId: () => USER,
    });
}

const grantsOf = (roles: string[]) => principalWith(roles).grants;

async function run(handler: unknown): Promise<{ error: AppError | undefined; req: Request }> {
    const req = { headers: {}, params: {}, query: {}, body: {} } as unknown as Request;
    const next = jest.fn();
    await (handler as (r: Request, res: unknown, n: jest.Mock) => Promise<void>)(req, {}, next);
    return { error: next.mock.calls[0]?.[0] as AppError | undefined, req };
}

describe('the permission catalog', () => {
    it('defines drop:read:masked at MASKED scope with its description', () => {
        const permission = findCatalogPermission('drop:read:masked');
        expect(permission).toBeDefined();
        expect(permission?.scope).toBe('MASKED');
        expect(permission?.action).toBe('READ');
        expect(permission?.description).toBe(
            "View any drop's catalog record and content, without sales, stock, supplier or pricing data.",
        );
    });
});

describe('the role catalog', () => {
    const contentManager = findRoleDefinition('HITBOX_CONTENT_MANAGER')!;

    it('gives the Content Manager drop:read:masked instead of drop:read:global', () => {
        expect(contentManager.permissions).toContain('drop:read:masked');
        expect(contentManager.permissions).not.toContain('drop:read:global');
    });

    it('keeps every other Content Manager grant', () => {
        for (const key of [
            'content-unlock:manage:global',
            'assets-documents-upload:manage:global',
            'collectible-instance:update:global',
            'age-specific-flag:read:masked',
            'general-location:read:masked',
        ]) {
            expect(contentManager.permissions).toContain(key);
        }
    });

    it('passes the integrity check: every key is in the catalog and in the role’s domain', () => {
        // assertCatalogIntegrity() runs when role-catalog.ts loads, so reaching
        // this line already means it passed; re-check the masked grant anyway.
        for (const role of ROLE_CATALOG) {
            for (const key of role.permissions) {
                const permission = findCatalogPermission(key);
                expect(permission).toBeDefined();
                expect(permission?.domain).toBe(role.domain);
            }
        }
    });

    it('keeps the Drop Manager and System Admin on full drop reads', () => {
        // The Drop Manager and System Admin read through drop:manage:global.
        expect(findRoleDefinition('HITBOX_DROP_MANAGER')!.permissions).toContain('drop:manage:global');
        expect(findRoleDefinition('HITBOX_SYSTEM_ADMIN')!.permissions).toContain('drop:manage:global');
    });
});

describe('the engine', () => {
    it('resolves the Content Manager’s drop:read at MASKED visibility', () => {
        const decision = decide(principalWith(CONTENT_MANAGER), { resource: 'DROP', action: 'READ' } as never);
        expect(decision.allowed).toBe(true);
        expect((decision as { visibility: string }).visibility).toBe('MASKED');
    });

    it('resolves the Drop Manager’s drop:read at FULL visibility', () => {
        const decision = decide(principalWith(DROP_MANAGER), { resource: 'DROP', action: 'READ' } as never);
        expect((decision as { visibility: string }).visibility).toBe('FULL');
    });
});

describe("requirePermission('drop:read', { minVisibility: 'FULL' })", () => {
    const commerce = { minVisibility: 'FULL' } as const;

    it('refuses the Content Manager with 403 AUTHZ_FORBIDDEN', async () => {
        const { error } = await run(makeGuard(grantsOf(CONTENT_MANAGER)).requirePermission('drop:read', commerce));
        expect(error).toBeInstanceOf(AppError);
        expect(error?.statusCode).toBe(403);
        expect(error?.code).toBe(ACCESS_CONTROL_ERROR_CODES.FORBIDDEN);
    });

    it.each([
        ['Drop Manager', DROP_MANAGER],
        ['System Admin', SYSTEM_ADMIN],
    ])('admits the %s', async (_name, roles) => {
        const { error, req } = await run(makeGuard(grantsOf(roles)).requirePermission('drop:read', commerce));
        expect(error).toBeUndefined();
        expect(req.authz?.visibility).toBe('FULL');
    });

    it('refuses a buyer, whose drop:read:public is below FULL', async () => {
        const { error } = await run(makeGuard(grantsOf(['BUYER_COLLECTOR'])).requirePermission('drop:read', commerce));
        expect(error?.statusCode).toBe(403);
    });

    it('admits a Brand Admin on their own organization’s drop', async () => {
        const grants = [
            ...grantsForRole('BUYER_COLLECTOR'),
            ...grantsForRole('BRAND_ADMIN', { scopeType: RoleScopeType.ORGANIZATION, scopeId: ORG_A }),
        ];
        const guard = makeGuard(grants);
        const own = await run(guard.requirePermission('drop:read', { ...commerce, context: () => ({ organizationId: ORG_A }) }));
        expect(own.error).toBeUndefined();
        const other = await run(guard.requirePermission('drop:read', { ...commerce, context: () => ({ organizationId: ORG_B }) }));
        expect(other.error?.statusCode).toBe(403);
    });

    it('applies to requireAnyPermission too', async () => {
        const refused = await run(makeGuard(grantsOf(CONTENT_MANAGER)).requireAnyPermission(['drop:read'], commerce));
        expect(refused.error?.statusCode).toBe(403);
        const admitted = await run(makeGuard(grantsOf(DROP_MANAGER)).requireAnyPermission(['drop:read'], commerce));
        expect(admitted.error).toBeUndefined();
    });
});

describe('the content routes a masked drop reader still needs', () => {
    // Drop content, rewards and the exclusive-content unit picker
    // (/admin/rewards/drops/:dropId/units) are gated on content-unlock:manage,
    // globalOnly; media on assets-documents-upload. None of them asks for drop:read.
    it.each([
        ['content-unlock:manage', { globalOnly: true }],
        ['assets-documents-upload:create', {}],
        ['assets-documents-upload:read', {}],
        ['assets-documents-upload:delete', {}],
    ])('admits the Content Manager on %s', async (capability, options) => {
        const { error } = await run(makeGuard(grantsOf(CONTENT_MANAGER)).requirePermission(capability, options));
        expect(error).toBeUndefined();
    });
});

describe("requirePermission('drop:read') with no minVisibility", () => {
    it('still admits the Content Manager, at MASKED (the drop list, detail and parts routes)', async () => {
        const { error, req } = await run(makeGuard(grantsOf(CONTENT_MANAGER)).requirePermission('drop:read'));
        expect(error).toBeUndefined();
        expect(req.authz?.visibility).toBe('MASKED');
    });

    it('still admits the Content Manager on an organization’s drop (context does not narrow a masked grant)', async () => {
        const { error } = await run(
            makeGuard(grantsOf(CONTENT_MANAGER)).requirePermission('drop:read', {
                context: () => ({ organizationId: ORG_A }),
            }),
        );
        expect(error).toBeUndefined();
    });
});
