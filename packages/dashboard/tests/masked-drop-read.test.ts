import { describe, expect, it, jest } from '@jest/globals';
import { DashboardService } from '../src/service/dashboard.service';
import { buildAccess, seesFull } from '../src/domain/dashboard-access';
import type { DashboardPrincipal } from '../src/domain/dashboard-access';

/**
 * The dashboard for a masked drop reader (`drop:read:masked`, the Content
 * Manager). docs/authorization/masked-drop-read.md.
 *
 *   GET /admin/dashboard            → no per-status drop breakdown, no inventory
 *   GET /admin/dashboard/products   → rows without complianceStatus
 *   GET /admin/dashboard/demand-signals, /supply → 403
 *
 * The Drop Manager keeps the full drop view, less sales figures
 * (drop-sales-visibility.test.ts).
 */

// Real grants, copied from the seeded role catalog (role-catalog.ts). Every
// account also holds BUYER_COLLECTOR, so its keys are included.
const BUYER = [
    'self-profile:read:own', 'self-profile:update:own', 'my-collections:read:own',
    'my-collections:manage:own', 'nfc-tag-claim:claim:own', 'content-unlock:read:own',
    'order:create:own', 'order:read:own', 'address:manage:own',
    'notification-config:update:own', 'drop:read:public', 'collectible-instance:read:public',
    'search-discover:read:public',
];

const CONTENT_MANAGER: DashboardPrincipal = {
    userId: 'content-1',
    permissions: [
        ...BUYER,
        'content-unlock:manage:global',
        'assets-documents-upload:manage:global',
        'age-specific-flag:read:masked',
        'general-location:read:masked',
        'collectible-instance:update:global',
        'drop:read:masked',
    ],
    roles: [{ roleId: 'r1', roleName: 'HITBOX_CONTENT_MANAGER', organizationId: null }],
};

const DROP_MANAGER: DashboardPrincipal = {
    userId: 'drops-1',
    permissions: [
        ...BUYER,
        'drop:manage:global',
        'collectible-instance:manage:global',
        'reports-dashboards:read:global',
    ],
    roles: [{ roleId: 'r2', roleName: 'HITBOX_DROP_MANAGER', organizationId: null }],
};

const INVENTORY_ROW = {
    productId: 'p1', name: 'Neon Drift', totalSupply: 100,
    reserved: 2, committed: 10, claimed: 30, available: 58,
};

const PRODUCT_ROW = {
    id: 'p1', publicCode: 'DRP1', name: 'Neon Drift', status: 'DRAFT', totalSupply: 100,
    complianceStatus: 'PENDING', isAgeSpecific: false, kind: 'SINGLE',
};

function build() {
    const overrides: Record<string, unknown> = {
        productCounts: { total: 3, newProducts: 1, byStatus: { DRAFT: 1, SUBMITTED: 1, IN_REVIEW: 1 } },
        inventory: [INVENTORY_ROW],
        contentSummary: { totalBundles: 1, activeBundles: 1, newBundles: 0, unlocksThisPeriod: 7, avgAccessCount: 1 },
        provenanceSummary: { claimed: {}, lifecycle: {}, resaleBlocked: 0, tampered: 0, cases: {} },
        paymentCounts: { counts: {}, needsReview: 0, amounts: [] },
        refundCounts: {},
        orderCounts: { total: 0, newOrders: 0, previousNewOrders: 0, byStatus: {} },
        operations: {},
        listProducts: { total: 1, items: [PRODUCT_ROW] },
        demandSignals: { items: [] },
        listSupplyBatches: { total: 0, items: [] },
        listActivity: { total: 0, items: [] },
    };
    const calls: Record<string, jest.Mock> = {};
    const repository = new Proxy({}, {
        get(_target, name: string) {
            calls[name] ??= jest.fn(async () => (name in overrides ? structuredClone(overrides[name]) : []));
            return calls[name];
        },
    });
    const service = new DashboardService({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        repository: repository as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } as any,
    });
    return { service, calls };
}

const query = { period: 'month' } as never;
const page = { period: 'month', page: 1, limit: 20 } as never;
const STATUS_KEYS = ['draft', 'submitted', 'inReview', 'approved', 'rejected', 'published', 'active', 'ended', 'archived'];

describe('seesFull', () => {
    it('is false for the Content Manager’s drop grant and true for the Drop Manager’s', () => {
        expect(seesFull(buildAccess(CONTENT_MANAGER), 'drop')).toBe(false);
        expect(seesFull(buildAccess(DROP_MANAGER), 'drop')).toBe(true);
    });
});

describe('GET /admin/dashboard (overview)', () => {
    it('gives a masked drop reader the drop counts without the status breakdown or inventory', async () => {
        const { service, calls } = build();
        const response = await service.build(CONTENT_MANAGER, query);
        expect(response.products).toEqual({ total: 3, new: 1 });
        for (const key of [...STATUS_KEYS, 'inventory']) expect(response.products).not.toHaveProperty(key);
        expect(calls.inventory).toBeUndefined();
    });

    it('lists no withheld sections and no finance for a masked drop reader', async () => {
        const { service } = build();
        const response = await service.build(CONTENT_MANAGER, query);
        for (const key of ['withheld', 'withheldSections', 'hiddenSections', 'finance']) {
            expect(response).not.toHaveProperty(key);
        }
    });

    it('keeps the status breakdown and an inventory preview for the Drop Manager', async () => {
        const { service } = build();
        const response = await service.build(DROP_MANAGER, query);
        expect(response.products).toMatchObject({
            total: 3, new: 1, draft: 1, submitted: 1, inReview: 1, approved: 0,
            inventory: [{ productId: 'p1', name: 'Neon Drift', totalSupply: 100, available: 58 }],
        });
    });
});

describe('GET /admin/dashboard/products (the Drops list)', () => {
    it('reaches a masked drop reader, without complianceStatus on any row', async () => {
        const { service } = build();
        const result = await service.products(CONTENT_MANAGER, page);
        expect(result.total).toBe(1);
        expect(result.items[0]).toMatchObject({ id: 'p1', name: 'Neon Drift', status: 'DRAFT', totalSupply: 100 });
        expect(result.items[0]).not.toHaveProperty('complianceStatus');
    });

    it('is unchanged for the Drop Manager', async () => {
        const { service } = build();
        const result = await service.products(DROP_MANAGER, page);
        expect(result.items[0]).toEqual(PRODUCT_ROW);
    });
});

describe('demand signals and supply', () => {
    it.each([
        ['demand-signals', (s: DashboardService, p: DashboardPrincipal) => s.demandSignals(p, query)],
        ['supply', (s: DashboardService, p: DashboardPrincipal) => s.supply(p, page)],
    ])('GET /admin/dashboard/%s → 403 AUTHZ_FORBIDDEN for a masked drop reader, OK for the Drop Manager', async (_name, call) => {
        const { service, calls } = build();
        await expect(call(service, CONTENT_MANAGER)).rejects.toMatchObject({
            statusCode: 403,
            code: 'AUTHZ_FORBIDDEN',
        });
        expect(calls.demandSignals).toBeUndefined();
        expect(calls.listSupplyBatches).toBeUndefined();
        await expect(call(service, DROP_MANAGER)).resolves.toBeDefined();
    });
});
