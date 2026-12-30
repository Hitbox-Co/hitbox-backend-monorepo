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
import { createProductsModule } from '../src/module';
import { ProductRepository } from '../src/repository/product.repository';
import { ProductService } from '../src/service/product.service';
import { DropTypeService } from '../src/drop-type/drop-type.service';
import { buildProductDetailAccess } from '../src/domain/product-access';
import type { ProductDetailAccess } from '../src/domain/product-access';

/**
 * A masked drop reader (`drop:read:masked`, the Content Manager) against the
 * products routes, through the REAL access-control guard and the seeded role
 * catalog. docs/authorization/masked-drop-read.md.
 *
 * Refused (403): drop types, drop prices. Reached (200): drop detail, parts.
 * The services behind the routes are stubbed; what is under test is the gate
 * and what the controller tells the service about the caller.
 */

const ORG = 'org-1';
const DROP = '8c1e2f6a-0000-4000-8000-000000000000';

/** Every account also holds BUYER_COLLECTOR (`drop:read:public`). */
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
                resource: p.resource,
                action: p.action,
                scope: p.scope,
                domain: p.domain,
                roleId: `role_${roleName}`,
                roleName,
                roleDomain: role.domain,
                assignmentScopeType: role.defaultScopeType,
                assignmentScopeId: null,
                fieldAllowlist: [],
            };
        });
    });

const userOf = (req: Request) => req.header('x-user') ?? undefined;

let server: Server;
let base: string;
const detailAccess: ProductDetailAccess[] = [];

beforeAll(async () => {
    jest.spyOn(ProductRepository.prototype, 'organizationIdOf').mockResolvedValue(ORG);
    jest.spyOn(ProductService.prototype, 'listPrices').mockResolvedValue([]);
    jest.spyOn(ProductService.prototype, 'listParts').mockResolvedValue([]);
    jest.spyOn(ProductService.prototype, 'getDetail').mockImplementation(async (_input, access) => {
        detailAccess.push(access);
        return {} as never;
    });
    jest.spyOn(DropTypeService.prototype, 'list').mockResolvedValue([]);
    jest.spyOn(DropTypeService.prototype, 'get').mockResolvedValue({} as never);

    const guard = createRequirePermission({
        grants: { findGrantsByUserId: async (id: string) => grantsFor(id) as never },
        resolvePrincipalId: userOf,
    });
    const products = createProductsModule({
        prisma: {} as never,
        eventBus: { subscribe: jest.fn(), publish: jest.fn() } as never,
        guard,
        resolvePrincipal: async (req) => ({ permissions: keysFor(userOf(req) ?? '') }),
    });
    const passAuth = (_req: Request, _res: unknown, next: () => void) => next();
    const app = express();
    app.use('/admin/drop-types', products.createDropTypesRouter(passAuth as never));
    app.use('/admin/products', products.createAdminRouter(passAuth as never));
    app.use((err: { statusCode?: number; code?: string }, _req: Request, res: express.Response, _next: unknown) => {
        res.status(err.statusCode ?? 500).json({ error: { code: err.code } });
    });
    await new Promise<void>((resolve) => {
        server = app.listen(0, resolve);
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    jest.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

const get = (path: string, user: string) => fetch(`${base}${path}`, { headers: { 'x-user': user } });

const COMMERCE_ROUTES = ['/admin/drop-types', '/admin/drop-types/TEE', `/admin/products/${DROP}/prices`];
const CONTENT_ROUTES = [`/admin/products/${DROP}`, `/admin/products/${DROP}/parts`];

describe('routes a masked drop reader is refused', () => {
    it.each(COMMERCE_ROUTES)('GET %s → 403 AUTHZ_FORBIDDEN for the Content Manager', async (path) => {
        const res = await get(path, 'content');
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: { code: 'AUTHZ_FORBIDDEN' } });
    });

    it.each(COMMERCE_ROUTES)('GET %s → 200 for the Drop Manager', async (path) => {
        expect((await get(path, 'drops')).status).toBe(200);
    });

    it.each(COMMERCE_ROUTES)('GET %s → 200 for the System Admin', async (path) => {
        expect((await get(path, 'admin')).status).toBe(200);
    });
});

describe('routes a masked drop reader still reaches', () => {
    it.each(CONTENT_ROUTES)('GET %s → 200 for the Content Manager', async (path) => {
        expect((await get(path, 'content')).status).toBe(200);
    });

    it('tells the detail service the Content Manager is masked and the Drop Manager is not', async () => {
        detailAccess.length = 0;
        await get(`/admin/products/${DROP}`, 'content');
        await get(`/admin/products/${DROP}`, 'drops');
        expect(detailAccess.map((a) => a.commerceVisible)).toEqual([false, true]);
    });
});

// ── Field omission on the detail response ───────────────────────────────────

const unit = {
    id: 'sku-1', skuCode: 'G1-000001', serialNumber: 1, variantId: null,
    claimedStatus: 'UNCLAIMED', ownerId: null, owner: null, tagId: null,
    tagLifecycleState: null, vendorId: null, resaleBlocked: false, resaleBlockedReason: null,
    tamperStatus: null, lastTapCounter: null, isActive: true, createdAt: new Date('2026-01-01T00:00:00Z'),
};

const record = {
    id: DROP, name: 'Tee', status: 'PUBLISHED', totalSupply: 100,
    complianceStatus: 'APPROVED', purchaseLimit: 2, oddsDisclosureRef: 'odds.pdf',
    price: { amount: '25.00', currency: 'USD', isFree: false, marketId: null },
};

function detailService(kind: 'SINGLE' | 'GROUP') {
    const repo = {
        findById: jest.fn(async () => ({ ...record, kind })),
        performance: jest.fn(async () => ({
            skuTotal: 100, claimed: 4, unclaimed: 96,
            reservedHeld: 1, reservedCommitted: 2, orders: 5,
            ordersByStatus: { PAID: 5 }, revenue: { USD: '125.00' },
            resaleActive: 1, wishlists: 7,
        })),
        listSkuUnits: jest.fn(async () => ({ total: 1, items: [unit] })),
        groupBoxesTaken: jest.fn(async () => ({ sold: 3, held: 1 })),
    };
    jest.restoreAllMocks();
    const service = new ProductService({ products: repo } as never);
    (service as unknown as { toResponse: (p: unknown) => unknown }).toResponse = ({ kind: _k, ...p }: { kind: string }) => p;
    return { service, repo };
}

const input = { id: DROP, skuPage: 1, skuLimit: 50 };
const contentManager = buildProductDetailAccess(keysFor('content'), 'MASKED');
const systemAdmin = buildProductDetailAccess(keysFor('admin'), 'FULL');

const OMITTED_TOP = ['complianceStatus', 'purchaseLimit', 'oddsDisclosureRef', 'price', 'boxes'];
const OMITTED_PERFORMANCE = [
    'orders', 'ordersByStatus', 'revenue', 'wishlists', 'resaleActive', 'reservedHeld', 'reservedCommitted',
];

describe('GET /admin/products/:id for a masked drop reader', () => {
    it.each(['SINGLE', 'GROUP'] as const)('omits every commerce field (%s drop)', async (kind) => {
        const { service, repo } = detailService(kind);
        const detail = await service.getDetail(input, contentManager);
        for (const key of OMITTED_TOP) expect(detail).not.toHaveProperty(key);
        for (const key of OMITTED_PERFORMANCE) expect(detail.performance).not.toHaveProperty(key);
        // A box's sales are not even counted for this caller.
        expect(repo.groupBoxesTaken).not.toHaveBeenCalled();
    });

    it('keeps totalSupply, skuTotal and the units — exclusive content picks serials 1…totalSupply', async () => {
        const { service } = detailService('SINGLE');
        const detail = await service.getDetail(input, contentManager);
        expect(detail).toMatchObject({ id: DROP, name: 'Tee', totalSupply: 100 });
        expect(detail.performance.skuTotal).toBe(100);
        expect(detail.skuUnits.items[0]?.serialNumber).toBe(1);
    });
});

describe('GET /admin/products/:id for the System Admin', () => {
    it('is unchanged: every field present', async () => {
        const { service } = detailService('GROUP');
        const detail = await service.getDetail(input, systemAdmin);
        expect(detail).toMatchObject({
            complianceStatus: 'APPROVED', purchaseLimit: 2, oddsDisclosureRef: 'odds.pdf',
            price: record.price, totalSupply: 100,
            boxes: { sold: 3, held: 1, remaining: 96 },
        });
        expect(detail.performance).toEqual({
            skuTotal: 100, claimed: 4, unclaimed: 96,
            reservedHeld: 1, reservedCommitted: 2, orders: 5,
            ordersByStatus: { PAID: 5 }, revenue: { USD: '125.00' },
            resaleActive: 1, wishlists: 7,
        });
    });
});

describe('buildProductDetailAccess', () => {
    it('is masked only when the matched grant is below FULL', () => {
        expect(buildProductDetailAccess([], 'MASKED').commerceVisible).toBe(false);
        expect(buildProductDetailAccess([], 'PUBLIC').commerceVisible).toBe(false);
        expect(buildProductDetailAccess([], 'FULL').commerceVisible).toBe(true);
        // No guard ran (in-process caller): full, as before.
        expect(buildProductDetailAccess([]).commerceVisible).toBe(true);
    });
});
