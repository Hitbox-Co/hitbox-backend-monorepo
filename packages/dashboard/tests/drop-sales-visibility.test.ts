import { describe, expect, it, jest } from '@jest/globals';
import { ROLE_CATALOG } from '@hitbox/access-control';
import { DashboardService } from '../src/service/dashboard.service';
import type { DashboardPrincipal } from '../src/domain/dashboard-access';

/**
 * A Drop Manager runs drops but holds no order grant, so the dashboard must
 * not say how drops are selling. docs/authorization/drop-sales-visibility.md.
 */

const ORG = '11111111-1111-4111-8111-111111111111';

const as = (roleNames: string[], organizationId: string | null = null): DashboardPrincipal => ({
    userId: 'u-1',
    permissions: roleNames.flatMap((name) => {
        const role = ROLE_CATALOG.find((r) => r.name === name);
        if (!role) throw new Error(`Unknown role ${name}`);
        return [...role.permissions];
    }),
    roles: roleNames.map((roleName) => ({ roleId: roleName, roleName, organizationId })),
});

const DROP_MANAGER = as(['HITBOX_DROP_MANAGER']);
/** What a provisioned staff account really holds: the default buyer role as well. */
const DROP_MANAGER_WITH_BUYER = as(['BUYER_COLLECTOR', 'HITBOX_DROP_MANAGER']);

const ROW = {
    productId: 'p1', name: 'Black Card 5', totalSupply: 10,
    reserved: 1, committed: 2, claimed: 3, sold: 4, available: 4,
};

function build() {
    const overrides: Record<string, unknown> = {
        productCounts: { total: 1, newProducts: 0, byStatus: { ACTIVE: 1 } },
        inventory: [ROW],
        contentSummary: {},
        provenanceSummary: { claimed: { CLAIMED: 3 } },
        paymentCounts: { counts: {}, needsReview: 0, amounts: [] },
        refundCounts: {},
        orderCounts: { total: 9, newOrders: 0, previousNewOrders: 0, byStatus: {} },
        operations: {},
        listOrders: { total: 0, items: [] },
        listResale: { total: 0, counts: {}, items: [] },
        listActivity: { total: 0, items: [] },
        userCounts: {},
    };
    const calls: Record<string, jest.Mock> = {};
    const repository = new Proxy({}, {
        get(_target, name: string) {
            calls[name] ??= jest.fn(async () => (name in overrides ? structuredClone(overrides[name]) : []));
            return calls[name];
        },
    });
    const service = new DashboardService({ repository, logger: {} } as never);
    return { service, calls };
}

const query = { period: 'month' } as never;
const page = { period: 'month', page: 1, limit: 20 } as never;

describe.each([
    ['Drop Manager', DROP_MANAGER],
    ['Drop Manager who also has a buyer account', DROP_MANAGER_WITH_BUYER],
])('dashboard for a %s', (_label, principal) => {
    it('previews inventory as supply and available only', async () => {
        const response = await build().service.build(principal, query);
        expect((response.products as { inventory: unknown }).inventory).toEqual([
            { productId: 'p1', name: 'Black Card 5', totalSupply: 10, available: 4 },
        ]);
    });

    it('has no orders, refunds, markets, operations or finance section', async () => {
        const { service, calls } = build();
        const response = await service.build(principal, query);
        for (const key of ['orders', 'refunds', 'markets', 'operations', 'finance', 'payments']) {
            expect(response).not.toHaveProperty(key);
        }
        expect(response.summary).toEqual({ totalProducts: 1 });
        expect(calls.orderCounts).toBeUndefined();
    });

    it('keeps the status counts and provenance', async () => {
        const response = await build().service.build(principal, query);
        expect(response.products).toMatchObject({ total: 1, active: 1 });
        expect(response.provenance).toEqual({ claimed: { CLAIMED: 3 } });
    });

    it('is refused the order and resale lists', async () => {
        const { service, calls } = build();
        await expect(service.orders(principal, page)).rejects.toMatchObject({ statusCode: 403 });
        await expect(service.resale(principal, page)).rejects.toMatchObject({ statusCode: 403 });
        expect(calls.listOrders).toBeUndefined();
        expect(calls.listResale).toBeUndefined();
    });
});

describe('a buyer', () => {
    it('cannot list orders through the dashboard with order:read:own', async () => {
        await expect(build().service.orders(as(['BUYER_COLLECTOR']), page)).rejects.toMatchObject({ statusCode: 403 });
    });
});

describe('everyone with a sales grant', () => {
    it.each([
        ['System Admin', as(['HITBOX_SYSTEM_ADMIN'])],
        ['Brand Admin', as(['BRAND_ADMIN'], ORG)],
        ['Brand Employee', as(['BRAND_EMPLOYEE'], ORG)],
    ])('%s keeps every inventory figure and the order list', async (_label, principal) => {
        const { service } = build();
        const response = await service.build(principal, query);
        expect((response.products as { inventory: unknown }).inventory).toEqual([ROW]);
        await expect(service.orders(principal, page)).resolves.toBeDefined();
    });

    it('an artist keeps reserved and sold on their own drops', async () => {
        const response = await build().service.build(as(['ARTIST'], ORG), query);
        expect((response.products as { inventory: unknown[] }).inventory[0]).toMatchObject({ reserved: 1, sold: 5 });
    });
});
