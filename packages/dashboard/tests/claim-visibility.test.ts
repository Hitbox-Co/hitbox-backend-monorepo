import { describe, expect, it, jest } from '@jest/globals';
import { DashboardService } from '../src/service/dashboard.service';
import { DashboardRepository } from '../src/repository/dashboard.repository';
import { buildAccess, claimBlindFor } from '../src/domain/dashboard-access';
import type { DashboardPrincipal } from '../src/domain/dashboard-access';

/**
 * GET /admin/dashboard must not tell an artist whether their units are claimed
 * (docs/finance/artist-payouts-and-claim-visibility.md, section 3).
 */

const ORG = '11111111-1111-4111-8111-111111111111';

// Real grants, copied from the seeded role catalog (role-catalog.ts).
const ARTIST: DashboardPrincipal = {
    userId: 'artist-1',
    permissions: [
        'drop:manage:organization',
        'release-approval:read:organization',
        'release-approval:approve:organization',
        'release-approval:reject:organization',
        'collectible-instance:manage:organization',
        'assets-documents-upload:manage:organization',
        'content-unlock:manage:organization',
        'reports-dashboards:read:own',
        'payment-royalty:read:own',
        'brand-artist-record:read:own',
        'brand-artist-record:update:own',
        'notification-config:update:own',
    ],
    roles: [{ roleId: 'r1', roleName: 'ARTIST', organizationId: ORG }],
};

const BRAND_EMPLOYEE: DashboardPrincipal = {
    userId: 'emp-1',
    permissions: [
        'drop:manage:organization',
        'release-approval:read:organization',
        'collectible-instance:manage:organization',
        'assets-documents-upload:manage:organization',
        'content-unlock:manage:organization',
        'reports-dashboards:read:organization',
        'notification-config:update:organization',
        'order:read:organization',
    ],
    roles: [{ roleId: 'r2', roleName: 'BRAND_EMPLOYEE', organizationId: ORG }],
};

/** Global staff holding just the sections under test. */
const STAFF: DashboardPrincipal = {
    userId: 'staff-1',
    permissions: [
        'drop:manage:global',
        'content-unlock:manage:global',
        'collectible-instance:manage:global',
    ],
    roles: [{ roleId: 'r3', roleName: 'HITBOX_DROP_MANAGER', organizationId: null }],
};

const INVENTORY_ROW = {
    productId: 'p1', name: 'Neon Drift', totalSupply: 100,
    reserved: 2, committed: 10, claimed: 30, sold: 40, available: 58,
};

function build() {
    const overrides: Record<string, unknown> = {
        productCounts: { total: 1, newProducts: 0, byStatus: {} },
        inventory: [INVENTORY_ROW],
        contentSummary: {
            totalBundles: 1, activeBundles: 1, newBundles: 0,
            unlocksThisPeriod: 7, avgAccessCount: 1,
        },
        provenanceSummary: { claimed: { CLAIMED: 30 }, lifecycle: {}, resaleBlocked: 0, tampered: 0, cases: {} },
        paymentCounts: { counts: {}, needsReview: 0, amounts: [] },
        refundCounts: {},
        orderCounts: { total: 0, newOrders: 0, previousNewOrders: 0, byStatus: {} },
        operations: {},
    };
    const calls: Record<string, jest.Mock> = {};
    const repository = new Proxy({}, {
        get(_target, name: string) {
            calls[name] ??= jest.fn(async () =>
                name in overrides ? structuredClone(overrides[name]) : []);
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

describe('claimBlindFor', () => {
    it('is true for an artist and false for brand staff and global staff', () => {
        expect(claimBlindFor(buildAccess(ARTIST), 'drop')).toBe(true);
        expect(claimBlindFor(buildAccess(BRAND_EMPLOYEE), 'drop')).toBe(false);
        expect(claimBlindFor(buildAccess(STAFF), 'drop')).toBe(false);
    });
});

describe('dashboard overview for an artist', () => {
    it('folds claimed and committed into sold and keeps available', async () => {
        const { service } = build();
        const response = await service.build(ARTIST, { period: 'month' } as never);
        const products = response.products as { inventory: Record<string, unknown>[] };
        expect(products.inventory).toEqual([
            { productId: 'p1', name: 'Neon Drift', totalSupply: 100, reserved: 2, sold: 40, available: 58 },
        ]);
        expect(products.inventory[0]).not.toHaveProperty('claimed');
        expect(products.inventory[0]).not.toHaveProperty('committed');
    });

    it('returns no provenance section and never queries it', async () => {
        const { service, calls } = build();
        const response = await service.build(ARTIST, { period: 'month' } as never);
        expect(response).not.toHaveProperty('provenance');
        expect(calls.provenanceSummary).toBeUndefined();
    });

    it('returns content without unlocksThisPeriod', async () => {
        const { service } = build();
        const response = await service.build(ARTIST, { period: 'month' } as never);
        expect(response.content).toBeDefined();
        expect(response.content).not.toHaveProperty('unlocksThisPeriod');
    });
});

describe('dashboard overview for staff and brand staff', () => {
    it.each([
        ['global staff', STAFF],
        ['brand employee', BRAND_EMPLOYEE],
    ])('%s keeps claimed, committed, provenance and unlocks', async (_label, principal) => {
        const { service } = build();
        const response = await service.build(principal, { period: 'month' } as never);
        const products = response.products as { inventory: Record<string, unknown>[] };
        expect(products.inventory[0]).toEqual(INVENTORY_ROW);
        expect(response.provenance).toMatchObject({ claimed: { CLAIMED: 30 } });
        expect(response.content).toMatchObject({ unlocksThisPeriod: 7 });
    });
});

describe('provenance.cases organization filter', () => {
    function fakePrisma() {
        const supportGroupBy = jest.fn(async () => [{ status: 'OPEN', _count: { _all: 2 } }]);
        const prisma = {
            sku: {
                groupBy: jest.fn(async () => []),
                count: jest.fn(async () => 0),
            },
            supportCase: { groupBy: supportGroupBy },
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return { repository: new DashboardRepository(prisma as any), supportGroupBy };
    }

    it('confines support cases to the caller organizations through the unit', async () => {
        const { repository, supportGroupBy } = fakePrisma();
        const result = await repository.provenanceSummary([ORG]);
        expect(supportGroupBy).toHaveBeenCalledWith(expect.objectContaining({
            where: { sku: { drop: { organizationId: { in: [ORG] } } } },
        }));
        expect(result.cases).toEqual({ OPEN: 2 });
    });

    it('stays platform-wide for an unrestricted caller', async () => {
        const { repository, supportGroupBy } = fakePrisma();
        await repository.provenanceSummary(null);
        expect(supportGroupBy).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
    });
});

describe('dashboard money for an artist (payout rules)', () => {
    it('counts returns, and sums sale royalties only, with no deductions', async () => {
        const { service, calls } = build();
        calls.artistReturnsCount = jest.fn(async () => 3);
        const response = await service.build(ARTIST, { period: 'month' } as never);
        expect(response.returns).toEqual({ count: 3 });
        expect(calls.artistReturnsCount).toHaveBeenCalledWith('artist-1', expect.anything());
        expect(calls.royaltyTotals!.mock.calls[0]![2]).toEqual({ salesOnly: true });
    });

    it('staff keep the full royalty figure and get no returns block', async () => {
        const { service, calls } = build();
        const finance: DashboardPrincipal = {
            userId: 'fin-1',
            permissions: ['payment-royalty:read:global'],
            roles: [{ roleId: 'r4', roleName: 'HITBOX_FINANCE_ADMIN', organizationId: null }],
        };
        const response = await service.build(finance, { period: 'month' } as never);
        expect(response).not.toHaveProperty('returns');
        expect(calls.royaltyTotals!.mock.calls[0]![2]).toEqual({ salesOnly: false });
    });
});
