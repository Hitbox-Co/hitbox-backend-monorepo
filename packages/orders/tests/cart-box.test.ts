import { describe, expect, it, jest } from '@jest/globals';
import { CartService } from '../src/service/cart.service';

/** A box (group drop) in the cart: docs/products/group-drops.md, docs/mobile-app/cart-api.md. */

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;

const boxCard = {
    id: 'box', name: 'Starter box', isViewable: true, isPurchasable: true, unavailableReason: null, status: 'ACTIVE',
    price: { amount: '900.00', currency: 'INR', isFree: false }, variants: [],
    parts: [
        { dropId: 'tee', name: 'Tee', quantity: 1, variants: [{ id: 'M', label: 'M' }, { id: 'L', label: 'L' }] },
        { dropId: 'key', name: 'Key-chain', quantity: 1, variants: [] },
    ],
};

function build() {
    const created: any[] = [];
    const cart = {
        list: jest.fn(async () => created),
        count: jest.fn(async () => 0),
        findOne: jest.fn(async () => null),
        findBoxParts: jest.fn(async (id: string) => id === 'box'
            ? [
                { id: 'tee', name: 'Tee', variants: [{ id: 'M', label: 'M' }, { id: 'L', label: 'L' }] },
                { id: 'key', name: 'Key-chain', variants: [] },
            ]
            : null),
        create: jest.fn(async (input: any) => {
            const r = {
                id: `c${created.length}`, userId: 'u1', publicCode: null, createdAt: new Date(), updatedAt: new Date(),
                ...input, parts: input.parts ?? null, partsKey: input.partsKey ?? '',
            };
            created.push(r);
            return r;
        }),
    };
    const catalog = { findCards: jest.fn(async () => [boxCard]) };
    return { service: new CartService({ cart: cart as never, catalog: catalog as never, logger: silentLogger }), cart };
}

describe('a box in the cart', () => {
    it('stores the picked sizes and hands them to checkout', async () => {
        const { service, cart } = build();
        const { item } = await service.add('u1', { productId: 'box', parts: [{ productId: 'tee', variantId: 'M' }] });
        expect(cart.create).toHaveBeenCalledWith(expect.objectContaining({ partsKey: 'tee=M' }));
        expect(item.parts).toEqual([{ productId: 'tee', name: 'Tee', variantId: 'M', label: 'M' }]);

        const view = await service.get('u1');
        expect(view.checkoutItems).toEqual([
            { productId: 'box', variantId: null, quantity: 1, parts: [{ productId: 'tee', variantId: 'M' }] },
        ]);
    });

    it('a part with sizes needs one picked', async () => {
        await expect(build().service.add('u1', { productId: 'box' }))
            .rejects.toMatchObject({ code: 'ORDERS_GROUP_VARIANT_REQUIRED' });
    });

    it('refuses a size from elsewhere, a drop not in the box, and picks on a normal drop', async () => {
        const { service } = build();
        await expect(service.add('u1', { productId: 'box', parts: [{ productId: 'tee', variantId: 'XL' }] }))
            .rejects.toMatchObject({ code: 'ORDERS_VARIANT_NOT_FOUND' });
        await expect(service.add('u1', { productId: 'box', parts: [{ productId: 'tee', variantId: 'M' }, { productId: 'cap', variantId: 'S' }] }))
            .rejects.toMatchObject({ code: 'ORDERS_GROUP_PART_INVALID' });
        await expect(service.add('u1', { productId: 'other', parts: [{ productId: 'tee', variantId: 'M' }] }))
            .rejects.toMatchObject({ code: 'ORDERS_GROUP_PART_INVALID' });
    });
});
