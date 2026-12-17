import { describe, expect, it, jest } from '@jest/globals';
import { CartService } from '../src/service/cart.service';

/** docs/mobile-app/cart-api.md */

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;

const card = (id: string, over: Record<string, unknown> = {}) => ({
    id, name: id, isViewable: true, isPurchasable: true, unavailableReason: null, status: 'ACTIVE',
    price: { amount: '110.00', currency: 'USD', isFree: false },
    variants: [{ id: 'v1', label: 'M', isActive: true }, { id: 'v2', label: 'L', isActive: false }], ...over,
});
const row = (productId: string, over: Record<string, unknown> = {}) => ({
    id: `c-${productId}`, userId: 'u1', productId, variantId: null, publicCode: null, quantity: 1,
    createdAt: new Date('2026-11-18T10:00:00Z'), updatedAt: new Date('2026-11-18T10:00:00Z'), ...over,
});

function build(opts: { cards?: unknown[]; rows?: unknown[]; existing?: unknown; count?: number } = {}) {
    const cart = {
        list: jest.fn(async () => opts.rows ?? []),
        count: jest.fn(async () => opts.count ?? 0),
        findOne: jest.fn(async () => opts.existing ?? null),
        findBoxParts: jest.fn(async () => null),
        create: jest.fn(async (input: { productId: string; variantId: string | null }) => row(input.productId, input)),
        deleteById: jest.fn(async () => 1),
        clear: jest.fn(async () => 3),
    };
    const catalog = { findCards: jest.fn(async () => opts.cards ?? [card('p1')]) };
    return { service: new CartService({ cart: cart as never, catalog: catalog as never, logger: silentLogger }), cart };
}

describe('CartService.add', () => {
    it('adds a purchasable drop (201)', async () => {
        const { service } = build();
        await expect(service.add('u1', { productId: 'p1', variantId: 'v1' })).resolves.toMatchObject({
            created: true, item: { productId: 'p1', variant: { id: 'v1', label: 'M' } },
        });
    });

    it('is idempotent', async () => {
        const { service, cart } = build({ existing: row('p1') });
        await expect(service.add('u1', { productId: 'p1' })).resolves.toMatchObject({ created: false });
        expect(cart.create).not.toHaveBeenCalled();
    });

    it.each([
        ['NOT_ON_SALE', 'ORDERS_NOT_PURCHASABLE'],
        ['CLOSED', 'ORDERS_NOT_PURCHASABLE'],
        ['NO_PRICE', 'ORDERS_NO_PRICE'],
    ])('refuses a drop that is %s with %s', async (reason, code) => {
        const { service } = build({ cards: [card('p1', { isPurchasable: false, unavailableReason: reason })] });
        await expect(service.add('u1', { productId: 'p1' })).rejects.toMatchObject({ statusCode: 400, code });
    });

    it('an unknown drop is a 404', async () => {
        await expect(build({ cards: [] }).service.add('u1', { productId: 'p1' })).rejects.toMatchObject({ statusCode: 404 });
    });

    it('a variant that is switched off or from another drop is a 404', async () => {
        const { service } = build();
        await expect(service.add('u1', { productId: 'p1', variantId: 'v2' })).rejects.toMatchObject({ code: 'ORDERS_VARIANT_NOT_FOUND' });
        await expect(service.add('u1', { productId: 'p1', variantId: 'zz' })).rejects.toMatchObject({ code: 'ORDERS_VARIANT_NOT_FOUND' });
    });

    it('a full cart is a 409', async () => {
        await expect(build({ count: 50 }).service.add('u1', { productId: 'p1' })).rejects.toMatchObject({ statusCode: 409, code: 'ORDERS_CART_FULL' });
    });
});

describe('CartService.get', () => {
    it('totals purchasable rows per currency and counts the rest', async () => {
        const { service } = build({
            rows: [row('a'), row('b'), row('c'), row('d')],
            cards: [
                card('a'),
                card('b', { price: { amount: '225.50', currency: 'USD', isFree: false } }),
                card('c', { price: { amount: '9.99', currency: 'EUR', isFree: false } }),
                card('d', { isPurchasable: false, unavailableReason: 'CLOSED' }),
            ],
        });
        const view = await service.get('u1');
        expect(view.summary).toEqual({
            itemCount: 4,
            purchasableCount: 3,
            subtotals: [{ currency: 'USD', amount: '335.50' }, { currency: 'EUR', amount: '9.99' }],
        });
        expect(view.items.map((i) => i.product?.id)).toEqual(['a', 'b', 'c', 'd']);
    });
});

describe('cart prices follow ?marketId=', () => {
    const MARKET = 'b2222222-2222-4222-8222-222222222222';
    const inr = (id: string, amount: string) =>
        card(id, { price: { amount, currency: 'INR', isFree: false, marketId: MARKET } });

    it('GET /cart asks the catalog for that market, and the subtotals follow the card prices', async () => {
        const { service } = build({
            rows: [row('p1'), row('p2')],
            cards: [inr('p1', '899.00'), inr('p2', '100.50')],
        });
        const view = await service.get('u1', MARKET);
        expect(view.summary.subtotals).toEqual([{ currency: 'INR', amount: '999.50' }]);
        expect((view.items[0]!.product as { price: { marketId: string } }).price.marketId).toBe(MARKET);
    });

    it('passes the market to the catalog on GET and on POST', async () => {
        const catalog = { findCards: jest.fn(async () => [card('p1')]) };
        const cart = {
            list: jest.fn(async () => [row('p1')]), count: jest.fn(async () => 0), findOne: jest.fn(async () => null),
            findBoxParts: jest.fn(async () => null),
            create: jest.fn(async (i: { productId: string; variantId: string | null }) => row(i.productId, i)),
        };
        const service = new CartService({ cart: cart as never, catalog: catalog as never, logger: silentLogger });
        await service.get('u1', MARKET);
        expect(catalog.findCards).toHaveBeenLastCalledWith(['p1'], MARKET);
        await service.add('u1', { productId: 'p1' }, MARKET);
        expect(catalog.findCards).toHaveBeenLastCalledWith(['p1'], MARKET);
    });

    it('without a market the catalog gets none (default-market behaviour unchanged)', async () => {
        const catalog = { findCards: jest.fn(async () => [card('p1')]) };
        const service = new CartService({
            cart: { list: jest.fn(async () => [row('p1')]) } as never, catalog: catalog as never, logger: silentLogger,
        });
        await service.get('u1');
        expect(catalog.findCards).toHaveBeenLastCalledWith(['p1'], undefined);
    });
});

describe('a drop that is not sold in the selected region', () => {
    const MARKET = 'b2222222-2222-4222-8222-222222222222';
    const regionLocked = (id: string) =>
        card(id, { price: null, isPurchasable: false, unavailableReason: 'NOT_AVAILABLE_IN_REGION' });

    it('stays in the cart, flagged, and is left out of the subtotals', async () => {
        const { service } = build({
            rows: [row('p1'), row('p2')],
            cards: [card('p1', { price: { amount: '899.00', currency: 'INR', isFree: false, marketId: MARKET } }), regionLocked('p2')],
        });
        const view = await service.get('u1', MARKET);
        expect(view.summary).toMatchObject({ itemCount: 2, purchasableCount: 1 });
        expect(view.summary.subtotals).toEqual([{ currency: 'INR', amount: '899.00' }]);
        expect(view.items[1]!.product).toMatchObject({ isPurchasable: false, unavailableReason: 'NOT_AVAILABLE_IN_REGION' });
    });

    it('cannot be added: 400 ORDERS_NO_PRICE, "not available in your region"', async () => {
        const { service } = build({ cards: [regionLocked('p1')] });
        await expect(service.add('u1', { productId: 'p1' }, MARKET)).rejects.toMatchObject({
            statusCode: 400,
            code: 'ORDERS_NO_PRICE',
            message: 'This drop is not available in your region.',
        });
    });
});

describe('CartService: quantity', () => {
    it('adds with a quantity (default 1)', async () => {
        const { service, cart } = build();
        await service.add('u1', { productId: 'p1', quantity: 3 });
        expect(cart.create).toHaveBeenCalledWith(expect.objectContaining({ quantity: 3 }));
        await service.add('u1', { productId: 'p1' });
        expect(cart.create).toHaveBeenLastCalledWith(expect.objectContaining({ quantity: 1 }));
    });

    it('adding something already in the cart leaves its quantity alone', async () => {
        const { service, cart } = build({ existing: row('p1', { quantity: 2 }) });
        await expect(service.add('u1', { productId: 'p1', quantity: 5 })).resolves.toMatchObject({
            created: false, item: { quantity: 2 },
        });
        expect(cart.create).not.toHaveBeenCalled();
    });

    it('the summary multiplies each price by its quantity, per currency', async () => {
        const { service } = build({
            rows: [row('p1', { quantity: 3 }), row('p2', { quantity: 1 })],
            cards: [card('p1'), card('p2', { price: { amount: '10.50', currency: 'USD', isFree: false } })],
        });
        const view = await service.get('u1');
        expect(view.summary.subtotals).toEqual([{ currency: 'USD', amount: '340.50' }]); // 3 × 110 + 10.50
        expect(view.summary.itemCount).toBe(2);
    });

    it('checkoutItems is the cart as a POST /checkout body, purchasable rows only', async () => {
        const { service } = build({
            rows: [row('p1', { quantity: 2, variantId: 'v1' }), row('p2', { quantity: 1 })],
            cards: [card('p1'), card('p2', { isPurchasable: false, unavailableReason: 'NOT_ON_SALE' })],
        });
        const view = await service.get('u1');
        expect(view.checkoutItems).toEqual([{ productId: 'p1', variantId: 'v1', quantity: 2 }]);
    });

    it('changes the quantity of the caller own row', async () => {
        const { service, cart } = build();
        (cart as unknown as { setQuantity: unknown }).setQuantity = jest.fn(async () => row('p1', { quantity: 4 }));
        await expect(service.setQuantity('u1', 'c-p1', 4)).resolves.toMatchObject({ quantity: 4, productId: 'p1' });
    });

    it('a row that is not the caller is a 404', async () => {
        const { service, cart } = build();
        (cart as unknown as { setQuantity: unknown }).setQuantity = jest.fn(async () => null);
        await expect(service.setQuantity('u1', 'c-x', 2)).rejects.toMatchObject({ statusCode: 404, code: 'ORDERS_CART_ITEM_NOT_FOUND' });
    });
});
