import { describe, expect, it, jest } from '@jest/globals';
import { ZodError } from 'zod';
import { AuthzController } from '../src/controller/authz.controller';
import { RoleAssignmentService } from '../src/service/role-assignment.service';
import { RoleAssignmentRepository } from '../src/repository/role-assignment.repository';
import { HITBOX_ENTITY_GROUP } from '../src/constants/access-control.constant';
import { listTeamQuerySchema } from '../src/dto/access-control.dto';

/**
 * GET /admin/authz/team?internalOnly=… — the Team screen's "HitBox staff" /
 * "All role-holders" toggle. `internalOnly` used to be `z.coerce.boolean()`,
 * which reads the string "false" as true, so the toggle never changed the list.
 */

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BRAND_GROUP = 'brand_org';
const ARTIST_GROUP = 'artist_org';

interface Assignment { scopeId: string | null; revokedAt: Date | null; role: { isActive: boolean; entityGroup: string; name: string } }
interface User { id: string; createdAt: Date; assignments: Assignment[] }

const live = (name: string, entityGroup: string, scopeId: string | null): Assignment =>
    ({ scopeId, revokedAt: null, role: { isActive: true, entityGroup, name } });

const USERS: User[] = [
    { id: 'staff', createdAt: new Date('2026-01-05'), assignments: [live('HITBOX_SYSTEM_ADMIN', HITBOX_ENTITY_GROUP, null)] },
    { id: 'brand-admin-a', createdAt: new Date('2026-01-04'), assignments: [live('BRAND_ADMIN', BRAND_GROUP, ORG_A)] },
    { id: 'brand-employee-a', createdAt: new Date('2026-01-03'), assignments: [live('BRAND_EMPLOYEE', BRAND_GROUP, ORG_A)] },
    { id: 'artist-a', createdAt: new Date('2026-01-02'), assignments: [live('ARTIST', ARTIST_GROUP, ORG_A)] },
    { id: 'brand-admin-b', createdAt: new Date('2026-01-01'), assignments: [live('BRAND_ADMIN', BRAND_GROUP, ORG_B)] },
    {
        id: 'revoked', createdAt: new Date('2025-12-01'),
        assignments: [{ ...live('BRAND_ADMIN', BRAND_GROUP, ORG_A), revokedAt: new Date('2026-02-01') }],
    },
];

/** Applies the parts of the `where` that `findTeam` builds. */
type LiveWhere = { revokedAt: null; role: { isActive: boolean; entityGroup?: string }; scopeId?: { in: string[] } };
function matches(a: Assignment, w: LiveWhere): boolean {
    if (a.revokedAt !== null) return false;
    if (a.role.isActive !== w.role.isActive) return false;
    if (w.role.entityGroup !== undefined && a.role.entityGroup !== w.role.entityGroup) return false;
    if (w.scopeId && (a.scopeId === null || !w.scopeId.in.includes(a.scopeId))) return false;
    return true;
}
function fakePrisma() {
    const select = (where: { roleAssignment_user: { some: LiveWhere } }) =>
        USERS.filter((u) => u.assignments.some((a) => matches(a, where.roleAssignment_user.some)));
    return {
        user: {
            count: jest.fn(async ({ where }: { where: { roleAssignment_user: { some: LiveWhere } } }) => select(where).length),
            findMany: jest.fn(async ({ where }: { where: { roleAssignment_user: { some: LiveWhere } } }) =>
                select(where).map((u) => ({
                    id: u.id, fullName: u.id, handle: null, email: `${u.id}@example.test`, avatarUrl: null,
                    isActive: true, createdAt: u.createdAt,
                    roleAssignment_user: u.assignments
                        .filter((a) => matches(a, where.roleAssignment_user.some))
                        .map((a, i) => ({
                            id: `${u.id}-${i}`, scopeType: a.scopeId ? 'ORGANIZATION' : 'GLOBAL', scopeId: a.scopeId,
                            grantedAt: u.createdAt,
                            role: { id: a.role.name, name: a.role.name, displayName: a.role.name, domain: 'X', entityGroup: a.role.entityGroup, isSystem: true },
                        })),
                }))),
        },
    };
}

const STAFF_PRINCIPAL = { permissions: ['employee-role-mgmt:manage:global'], roles: [{ roleId: 'r', roleName: 'HITBOX_SYSTEM_ADMIN', organizationId: null }] };
const BRAND_ADMIN_A = { permissions: ['employee-role-mgmt:manage:organization'], roles: [{ roleId: 'r', roleName: 'BRAND_ADMIN', organizationId: ORG_A }] };

async function callTeam(query: Record<string, string>, principal = STAFF_PRINCIPAL) {
    const repo = new RoleAssignmentRepository(fakePrisma() as never);
    const service = new RoleAssignmentService({ assignments: repo } as never);
    const guard = { describePrincipal: jest.fn(async () => principal) };
    const controller = new AuthzController({} as never, {} as never, service, {} as never, guard as never);
    let body: { total: number; items: { userId: string }[] } | undefined;
    let error: unknown;
    await new Promise<void>((resolve) => {
        const res = { json: (b: typeof body) => { body = b; resolve(); } };
        controller.listTeam({ query } as never, res as never, ((err: unknown) => { error = err; resolve(); }) as never);
    });
    return { ids: body?.items.map((i) => i.userId).sort() ?? [], total: body?.total, error };
}

describe('GET /admin/authz/team internalOnly', () => {
    it('omitted: HitBox staff only', async () => {
        const r = await callTeam({});
        expect(r.ids).toEqual(['staff']);
        expect(r.total).toBe(1);
    });

    it('internalOnly=true: HitBox staff only', async () => {
        expect((await callTeam({ internalOnly: 'true' })).ids).toEqual(['staff']);
    });

    it('internalOnly=false: brand and artist role-holders too, revoked roles still excluded', async () => {
        const r = await callTeam({ internalOnly: 'false' });
        expect(r.ids).toEqual(['artist-a', 'brand-admin-a', 'brand-admin-b', 'brand-employee-a', 'staff']);
        expect(r.total).toBe(5);
    });

    it('internalOnly=banana: validation error (400), nothing read', async () => {
        const r = await callTeam({ internalOnly: 'banana' });
        expect(r.error).toBeInstanceOf(ZodError);
        expect(r.ids).toEqual([]);
    });

    it('a Brand Admin with internalOnly=false sees only people in their own organizations', async () => {
        const r = await callTeam({ internalOnly: 'false' }, BRAND_ADMIN_A);
        expect(r.ids).toEqual(['artist-a', 'brand-admin-a', 'brand-employee-a']);
    });

    it('a Brand Admin with the default sees no one: none of their people are HitBox staff', async () => {
        expect((await callTeam({}, BRAND_ADMIN_A)).ids).toEqual([]);
    });
});

describe('listTeamQuerySchema.internalOnly', () => {
    it.each([
        [undefined, true], ['true', true], ['TRUE', true], ['1', true], [' false ', false], ['False', false], ['0', false],
    ])('%p → %p', (value, expected) => {
        const query = value === undefined ? {} : { internalOnly: value };
        expect(listTeamQuerySchema.parse(query).internalOnly).toBe(expected);
    });

    it.each(['banana', '', 'yes', 'no'])('rejects %p', (value) => {
        expect(listTeamQuerySchema.safeParse({ internalOnly: value }).success).toBe(false);
    });

    it('rejects the parameter repeated (?internalOnly=true&internalOnly=false)', () => {
        expect(listTeamQuerySchema.safeParse({ internalOnly: ['true', 'false'] }).success).toBe(false);
    });
});
