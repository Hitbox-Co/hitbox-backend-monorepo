import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import type { Request } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
    ROLE_CATALOG,
    createRequirePermission,
    findCatalogPermission,
} from '@hitbox/access-control';
import { createSupplyModule } from '../src/module';
import { SupplyService } from '../src/service/supply.service';
import { buildSupplyAccess } from '../src/domain/supply-access';

/**
 * Vendors and consignments are supplier and incoming-stock data: a masked drop
 * reader (`drop:read:masked`, the Content Manager) is refused with 403 through
 * the REAL guard and the seeded role catalog; the Drop Manager and System Admin
 * are not. docs/authorization/masked-drop-read.md.
 */

const ROLES: Record<string, string[]> = {
    content: ['BUYER_COLLECTOR', 'HITBOX_CONTENT_MANAGER'],
    drops: ['BUYER_COLLECTOR', 'HITBOX_DROP_MANAGER'],
    admin: ['BUYER_COLLECTOR', 'HITBOX_SYSTEM_ADMIN'],
};

const keysFor = (user: string): string[] =>
    (ROLES[user] ?? []).flatMap((name) => [...(ROLE_CATALOG.find((r) => r.name === name)?.permissions ?? [])]);

const grantsFor = (user: string) =>
    (ROLES[user] ?? []).flatMap((roleName) => {
        const role = ROLE_CATALOG.find((r) => r.name === roleName)!;
        return role.permissions.map((key) => {
            const p = findCatalogPermission(key)!;
            return {
                resource: p.resource, action: p.action, scope: p.scope, domain: p.domain,
                roleId: `role_${roleName}`, roleName, roleDomain: role.domain,
                assignmentScopeType: role.defaultScopeType, assignmentScopeId: null, fieldAllowlist: [],
            };
        });
    });

const userOf = (req: Request) => req.header('x-user') ?? undefined;
const principalOf = (user: string) => ({ userId: user, permissions: keysFor(user), roles: [] });

let server: Server;
let base: string;

beforeAll(async () => {
    jest.spyOn(SupplyService.prototype, 'listVendors').mockResolvedValue({ items: [] } as never);
    jest.spyOn(SupplyService.prototype, 'getVendor').mockResolvedValue({} as never);
    jest.spyOn(SupplyService.prototype, 'listBatches').mockResolvedValue({ items: [] } as never);
    jest.spyOn(SupplyService.prototype, 'getBatch').mockResolvedValue({} as never);

    const guard = createRequirePermission({
        grants: { findGrantsByUserId: async (id: string) => grantsFor(id) as never },
        resolvePrincipalId: userOf,
    });
    const supply = createSupplyModule({
        prisma: {} as never,
        eventBus: { subscribe: jest.fn(), publish: jest.fn() } as never,
        guard,
        resolvePrincipal: async (req) => principalOf(userOf(req) ?? ''),
    });
    const passAuth = (_req: Request, _res: unknown, next: () => void) => next();
    const app = express();
    app.use('/admin/supply', supply.createRouter(passAuth as never));
    app.use((err: { statusCode?: number; code?: string }, _req: Request, res: express.Response, _next: unknown) => {
        res.status(err.statusCode ?? 500).json({ error: { code: err.code } });
    });
    await new Promise<void>((resolve) => {
        server = app.listen(0, resolve);
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/supply`;
});

afterAll(async () => {
    jest.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

const ID = '8c1e2f6a-0000-4000-8000-000000000000';
const ROUTES = ['/vendors', `/vendors/${ID}`, '/batches', `/batches/${ID}`];
const get = (path: string, user: string) => fetch(`${base}${path}`, { headers: { 'x-user': user } });

describe('vendors and consignments', () => {
    it.each(ROUTES)('GET %s → 403 AUTHZ_FORBIDDEN for the Content Manager', async (path) => {
        const res = await get(path, 'content');
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: { code: 'AUTHZ_FORBIDDEN' } });
    });

    it.each(ROUTES)('GET %s → 200 for the Drop Manager', async (path) => {
        expect((await get(path, 'drops')).status).toBe(200);
    });

    it.each(ROUTES)('GET %s → 200 for the System Admin', async (path) => {
        expect((await get(path, 'admin')).status).toBe(200);
    });
});

describe('buildSupplyAccess', () => {
    it('gives a masked drop reader no consignment access (refused in the service too)', () => {
        expect(buildSupplyAccess(principalOf('content')).consignment).toBeNull();
    });

    it('still gives the Drop Manager consignment access', () => {
        expect(buildSupplyAccess(principalOf('drops')).consignment).not.toBeNull();
    });
});
