import { describe, expect, it, jest } from '@jest/globals';
import { ROLE_CATALOG } from '@hitbox/access-control';
import { ProductService } from '../src/service/product.service';
import { buildProductDetailAccess } from '../src/domain/product-access';

/**
 * GET /admin/products/:id: sales figures need an order grant and revenue a
 * payment grant; running the drop is not enough.
 * docs/authorization/drop-sales-visibility.md.
 */

const accessOf = (...roleNames: string[]) =>
    buildProductDetailAccess(
        roleNames.flatMap((name) => {
            const role = ROLE_CATALOG.find((r) => r.name === name);
            if (!role) throw new Error(`Unknown role ${name}`);
            return [...role.permissions];
        }),
        'FULL',
    );

const SALES = {
    reservedHeld: 1, reservedCommitted: 2, orders: 5, ordersByStatus: { PAID: 5 },
    resaleActive: 1, wishlists: 7,
};
const REVENUE = { revenue: { USD: '610.00' } };
const STOCK = { skuTotal: 10, claimed: 4, unclaimed: 6 };

function service(kind: 'SINGLE' | 'GROUP' = 'SINGLE') {
    const products = {
        findById: jest.fn(async () => ({
            id: 'd1', kind, totalSupply: 10, complianceStatus: 'APPROVED', purchaseLimit: 2,
            oddsDisclosureRef: 'odds.pdf', price: { amount: '305.00' },
        })),
        performance: jest.fn(async () => ({ ...STOCK, ...SALES, ...REVENUE })),
        listSkuUnits: jest.fn(async () => ({ total: 0, items: [] })),
        groupBoxesTaken: jest.fn(async () => ({ sold: 3, held: 1 })),
    };
    const instance = new ProductService({ products } as never);
    (instance as unknown as { toResponse: (p: unknown) => unknown }).toResponse = (p) => p;
    return instance;
}

const input = { id: 'd1', skuPage: 1, skuLimit: 50 };

describe('drop detail for a Drop Manager', () => {
    it.each([
        ['alone', accessOf('HITBOX_DROP_MANAGER')],
        ['with a buyer account', accessOf('BUYER_COLLECTOR', 'HITBOX_DROP_MANAGER')],
    ])('%s: minted and claimed figures only', async (_label, access) => {
        const detail = await service().getDetail(input, access);
        expect(detail.performance).toEqual(STOCK);
    });

    it('keeps the catalog record, price included', async () => {
        const detail = await service().getDetail(input, accessOf('HITBOX_DROP_MANAGER'));
        expect(detail).toMatchObject({
            totalSupply: 10, complianceStatus: 'APPROVED', purchaseLimit: 2,
            oddsDisclosureRef: 'odds.pdf', price: { amount: '305.00' },
        });
    });

    it('says how many boxes are left, not how many sold', async () => {
        const detail = await service('GROUP').getDetail(input, accessOf('HITBOX_DROP_MANAGER'));
        expect(detail.boxes).toEqual({ remaining: 6 });
    });
});

describe('drop detail for callers with a sales grant', () => {
    it.each(['HITBOX_SYSTEM_ADMIN', 'BRAND_ADMIN', 'ARTIST'])('%s keeps sales and revenue', async (role) => {
        const detail = await service('GROUP').getDetail(input, accessOf(role));
        expect(detail.performance).toMatchObject({ ...SALES, ...REVENUE });
        expect(detail.boxes).toEqual({ sold: 3, held: 1, remaining: 6 });
    });

    it('a Brand Employee keeps sales but sees no money', async () => {
        const detail = await service().getDetail(input, accessOf('BRAND_EMPLOYEE'));
        expect(detail.performance).toMatchObject(SALES);
        expect(detail.performance).not.toHaveProperty('revenue');
    });
});
