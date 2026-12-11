import { describe, expect, it, jest } from '@jest/globals';
import { ROLE_CATALOG } from '@hitbox/access-control';
import { ProductService } from '../src/service/product.service';
import { buildProductDetailAccess } from '../src/domain/product-access';

/**
 * GET /admin/products/:id must not tell an artist whether their units are
 * claimed (docs/finance/artist-payouts-and-claim-visibility.md, section 3).
 * Grants come from the seeded role catalog, so a change to ARTIST fails here.
 */

const grants = (roleName: string): string[] => {
    const role = ROLE_CATALOG.find((r) => r.name === roleName);
    if (!role) throw new Error(`Unknown role ${roleName}`);
    return [...role.permissions];
};

const ARTIST = buildProductDetailAccess(grants('ARTIST'));
const BRAND_ADMIN = buildProductDetailAccess(grants('BRAND_ADMIN'));
const SYSTEM_ADMIN = buildProductDetailAccess(grants('HITBOX_SYSTEM_ADMIN'));

const unit = {
    id: 'sku-1',
    skuCode: 'G1-000001',
    serialNumber: 1,
    variantId: null,
    claimedStatus: 'CLAIMED',
    ownerId: 'user-9',
    owner: { email: 'buyer@example.com', handle: 'buyer' },
    tagId: '04A39B2C5D6E80',
    tagLifecycleState: 'ACTIVE',
    vendorId: null,
    resaleBlocked: false,
    resaleBlockedReason: null,
    tamperStatus: null,
    lastTapCounter: 3,
    isActive: true,
    createdAt: new Date('2026-01-01T00:00:00Z'),
};

function build() {
    const products = {
        findById: jest.fn(async () => ({ id: 'd1' })),
        performance: jest.fn(async (_id: string, options: { claims?: boolean } = {}) => ({
            skuTotal: 10,
            ...(options.claims === false ? {} : { claimed: 4, unclaimed: 6 }),
            reservedHeld: 0,
            reservedCommitted: 1,
            orders: 5,
            ordersByStatus: {},
            revenue: {},
            resaleActive: 0,
            wishlists: 0,
        })),
        listSkuUnits: jest.fn(async () => ({ total: 1, items: [unit] })),
    };
    const service = new ProductService({ products } as never);
    (service as unknown as { toResponse: (p: unknown) => unknown }).toResponse = (p) => p;
    return { service, products };
}

const input = { id: 'd1', skuPage: 1, skuLimit: 50 };

describe('buildProductDetailAccess', () => {
    it('is claim-blind for an artist only', () => {
        expect(ARTIST.claimVisible).toBe(false);
        expect(BRAND_ADMIN.claimVisible).toBe(true);
        expect(SYSTEM_ADMIN.claimVisible).toBe(true);
    });

    it('treats an artist who is also a brand admin as an artist', () => {
        const both = buildProductDetailAccess([...grants('ARTIST'), ...grants('BRAND_ADMIN')]);
        expect(both.claimVisible).toBe(false);
    });
});

describe('product detail for an artist', () => {
    it('omits claim counts and never runs the claim count', async () => {
        const { service, products } = build();
        const detail = await service.getDetail(input, ARTIST);
        expect(detail.performance).not.toHaveProperty('claimed');
        expect(detail.performance).not.toHaveProperty('unclaimed');
        expect(detail.performance.skuTotal).toBe(10);
        expect(products.performance).toHaveBeenCalledWith('d1', { claims: false });
    });

    it('omits claim state, owner and tag lifecycle from every unit', async () => {
        const { service } = build();
        const detail = await service.getDetail(input, ARTIST);
        const item = detail.skuUnits.items[0];
        for (const key of [
            'claimedStatus', 'ownerId', 'ownerEmail', 'ownerHandle',
            'tagLifecycleState', 'lastTapCounter',
        ]) {
            expect(item).not.toHaveProperty(key);
        }
        expect(item?.serialNumber).toBe(1);
        expect(JSON.stringify(detail)).not.toMatch(/buyer@example\.com|CLAIMED/);
    });

    it('rejects ?claimedStatus= with a 400 before reading anything', async () => {
        const { service, products } = build();
        await expect(
            service.getDetail({ ...input, claimedStatus: 'CLAIMED' }, ARTIST),
        ).rejects.toMatchObject({ statusCode: 400, code: 'PRODUCTS_FILTER_NOT_ALLOWED' });
        expect(products.listSkuUnits).not.toHaveBeenCalled();
    });
});

describe('product detail for staff and brand admins', () => {
    it.each([
        ['system admin', SYSTEM_ADMIN],
        ['brand admin', BRAND_ADMIN],
    ])('a %s still gets every claim field and the filter', async (_label, access) => {
        const { service, products } = build();
        const detail = await service.getDetail({ ...input, claimedStatus: 'CLAIMED' }, access);
        expect(detail.performance).toMatchObject({ claimed: 4, unclaimed: 6 });
        expect(detail.skuUnits.items[0]).toMatchObject({
            claimedStatus: 'CLAIMED',
            ownerId: 'user-9',
            ownerEmail: 'buyer@example.com',
            ownerHandle: 'buyer',
            tagLifecycleState: 'ACTIVE',
            lastTapCounter: 3,
        });
        expect(products.listSkuUnits).toHaveBeenCalledWith(
            expect.objectContaining({ claimedStatus: 'CLAIMED' }),
        );
    });
});
