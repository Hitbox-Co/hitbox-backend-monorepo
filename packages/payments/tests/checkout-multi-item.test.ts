import { describe, expect, it, jest } from '@jest/globals';
import { PAYMENTS_ERROR_CODES } from '../src/constants/payments.constant';
import { basketLinesOf, checkoutQuoteSchema, checkoutSchema } from '../src/dto/payments.dto';
import { CheckoutService } from '../src/service/checkout.service';

/**
 * One checkout, many lines, ONE order and ONE PaymentIntent for the grand total.
 * Every collaborator is faked.
 */

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const V2 = '33333333-3333-4333-8333-333333333333';
const MARKET = '44444444-4444-4444-8444-444444444444';

const placedTwoLines = {
    orderId: 'o1', skuId: 's1', reservationId: 'r1', organizationId: null, marketId: 'm-in',
    unitPrice: '100.00', amount: '450.50', currency: 'INR', costOfGoods: null, expiresAt: '2026-12-04T10:15:00.000Z',
    lines: [
        { lineId: 'l1', position: 1, productId: P1, variantId: null, quantity: 2, unitPrice: '100.00', subtotal: '200.00', lineTotal: '200.00', skuIds: ['s1', 's2'], reservationIds: ['r1', 'r2'] },
        { lineId: 'l2', position: 2, productId: P2, variantId: V2, quantity: 1, unitPrice: '250.50', subtotal: '250.50', lineTotal: '250.50', skuIds: ['s3'], reservationIds: ['r3'] },
    ],
};

function build(opts: { multi?: boolean; sales?: Record<string, Record<string, unknown>>; taxed?: boolean; billing?: boolean } = {}) {
    const price: Record<string, string> = { [P1]: '100.00', [P2]: '250.50' };
    const orders = {
        quoteSale: jest.fn(async (input: { productId: string; quantity?: number; marketId?: string | null }) => ({
            productId: input.productId, variantId: null, marketId: input.marketId ?? 'm-in', currency: 'INR',
            unitPrice: price[input.productId] ?? '100.00', availability: 'IN_STOCK', unavailableReason: null,
            availableUnits: input.quantity ?? 1, ...(opts.sales?.[input.productId] ?? {}),
        })),
        findOpenCheckout: jest.fn(async () => null),
        placeOrder: jest.fn(async () => placedTwoLines),
    };
    const addresses = {
        resolveForCheckout: jest.fn(async () => ({
            shipping: null,
            billing: opts.billing === false ? null : { id: 'b1', countryCode: 'IN', state: 'KA' },
        })),
    };
    const tax = {
        // 12% inside the price, whatever it is.
        estimate: jest.fn(async (input: { unitPrice: string }) => {
            const total = Number(input.unitPrice);
            const net = Math.round((total / 1.12) * 100) / 100;
            return {
                countryCode: 'IN', stateCode: 'KA', taxType: 'GST' as const, taxRate: '12.000',
                subtotal: net.toFixed(2), taxAmount: (total - net).toFixed(2), totalAmount: total.toFixed(2),
            };
        }),
        taxedByDefault: jest.fn(async () => opts.taxed ?? false),
    };
    const payments = {
        createOrGet: jest.fn(async (row: { id: string }) => ({ transaction: { ...row, status: 'INITIATED', gatewayRef: null }, created: true })),
        transition: jest.fn(async () => 1),
    };
    const gateway = { name: 'STRIPE' as const, createCharge: jest.fn(async () => ({ gatewayRef: 'pi_1', clientToken: 'pi_1_secret', settled: false })), createRefund: jest.fn() };
    const eventBus = { publish: jest.fn() };
    const service = new CheckoutService({
        orders: orders as never, payments: payments as never,
        gatewayConfigs: { resolve: jest.fn(async () => ({ credentialsRef: 'secrets://stripe/platform' })) } as never,
        gateway: gateway as never, eventBus: eventBus as never, logger: silentLogger, holdSeconds: 900,
        addresses: addresses as never, tax: tax as never,
        multiItemEnabled: opts.multi ?? true,
    });
    return { service, orders, payments, gateway, eventBus, tax };
}

const twoItems = {
    items: [{ productId: P1, quantity: 2 }, { productId: P2, variantId: V2, quantity: 1 }],
    termsAccepted: true as const, gateway: 'STRIPE' as const,
};

describe('checkout: one order, one PaymentIntent for the whole basket', () => {
    it('places every line in one order and creates exactly ONE charge for the grand total', async () => {
        const { service, orders, gateway, payments } = build();
        const view = await service.checkout(twoItems as never, 'buyer-1');

        expect(orders.placeOrder).toHaveBeenCalledTimes(1);
        expect(orders.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
            lines: [
                { productId: P1, variantId: null, quantity: 2 },
                { productId: P2, variantId: V2, quantity: 1 },
            ],
        }));
        expect(gateway.createCharge).toHaveBeenCalledTimes(1);
        expect(gateway.createCharge).toHaveBeenCalledWith(expect.objectContaining({
            amount: '450.50', currency: 'INR', idempotencyKey: 'order:o1:attempt:1',
            metadata: { orderId: 'o1', lineCount: '2' },
        }));
        // One transaction row for the whole order, for the same amount.
        expect(payments.createOrGet).toHaveBeenCalledTimes(1);
        const row = (payments.createOrGet.mock.calls[0] as unknown as [{ amount: { toFixed: (n: number) => string } }])[0];
        expect(row.amount.toFixed(2)).toBe('450.50');
        expect(view).toMatchObject({ orderId: 'o1', amount: '450.50', lineCount: 2, clientToken: 'pi_1_secret' });
    });

    it('lists every held unit with the line it is for', async () => {
        const { service } = build();
        const view = await service.checkout(twoItems as never, 'buyer-1');
        expect(view.holds).toEqual([
            { reservationId: 'r1', skuId: 's1', orderLineId: 'l1' },
            { reservationId: 'r2', skuId: 's2', orderLineId: 'l1' },
            { reservationId: 'r3', skuId: 's3', orderLineId: 'l2' },
        ]);
        // The first unit is still on the old top-level fields.
        expect(view).toMatchObject({ skuId: 's1', reservationId: 'r1' });
    });

    it('the charge amount is what the quote called the total', async () => {
        const { service, gateway } = build();
        const quote = await service.quote({ items: twoItems.items } as never, 'buyer-1');
        const view = await service.checkout(twoItems as never, 'buyer-1');
        expect(quote.totals.totalAmount).toBe('450.50');
        expect(view.amount).toBe(quote.totals.totalAmount);
        expect(gateway.createCharge).toHaveBeenCalledWith(expect.objectContaining({ amount: quote.totals.totalAmount }));
    });

    it('the legacy single-product body still works and is read as one line', async () => {
        const { service, orders } = build();
        await service.checkout({ productId: P1, quantity: 1, termsAccepted: true, gateway: 'STRIPE' } as never, 'buyer-1');
        expect(orders.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
            lines: [{ productId: P1, variantId: null, quantity: 1 }],
        }));
    });

    it('the order is not placed twice on a retry: an open order for the same basket is resumed', async () => {
        const { service, orders } = build();
        orders.findOpenCheckout.mockResolvedValueOnce('o-open' as never);
        const resume = jest.spyOn(service, 'resume').mockResolvedValueOnce({ orderId: 'o-open' } as never);
        await expect(service.checkout(twoItems as never, 'buyer-1')).resolves.toMatchObject({ orderId: 'o-open' });
        expect(resume).toHaveBeenCalledWith('o-open', 'buyer-1');
        expect(orders.placeOrder).not.toHaveBeenCalled();
    });

    it('the Idempotency-Key goes to both the replay lookup and the order', async () => {
        const { service, orders } = build();
        await service.checkout(twoItems as never, 'buyer-1', { clientRequestKey: 'key-1' });
        expect(orders.findOpenCheckout).toHaveBeenCalledWith(expect.objectContaining({ clientRequestKey: 'key-1' }));
        expect(orders.placeOrder).toHaveBeenCalledWith(expect.objectContaining({ clientRequestKey: 'key-1' }));
    });

    it('a failure to hold any line passes through and no charge is made', async () => {
        const { service, orders, gateway, payments } = build();
        orders.placeOrder.mockRejectedValueOnce(Object.assign(new Error('sold out'), { code: 'ORDERS_OUT_OF_STOCK', statusCode: 409 }));
        await expect(service.checkout(twoItems as never, 'buyer-1')).rejects.toMatchObject({ code: 'ORDERS_OUT_OF_STOCK' });
        expect(gateway.createCharge).not.toHaveBeenCalled();
        expect(payments.createOrGet).not.toHaveBeenCalled();
    });

    it('asks for a billing address if ANY line is taxed without one, before holding anything', async () => {
        const { service, orders } = build({ taxed: true, billing: false });
        await expect(service.checkout(twoItems as never, 'buyer-1')).rejects.toMatchObject({
            code: PAYMENTS_ERROR_CODES.BILLING_ADDRESS_REQUIRED,
        });
        expect(orders.placeOrder).not.toHaveBeenCalled();
    });
});

describe('checkout: multi-item switch', () => {
    it.each([
        ['two lines', { items: [{ productId: P1, quantity: 1 }, { productId: P2, quantity: 1 }] }],
        ['two units of one line', { items: [{ productId: P1, quantity: 2 }] }],
        ['two units in the legacy body', { productId: P1, quantity: 2 }],
    ])('refuses %s while it is off, and holds nothing', async (_name, basket) => {
        const { service, orders } = build({ multi: false });
        await expect(service.checkout({ ...basket, termsAccepted: true, gateway: 'STRIPE' } as never, 'buyer-1')).rejects.toMatchObject({
            statusCode: 400, code: PAYMENTS_ERROR_CODES.MULTI_ITEM_DISABLED,
        });
        expect(orders.placeOrder).not.toHaveBeenCalled();
    });

    it('refuses it in the quote too, so the app does not show a price it cannot charge', async () => {
        const { service } = build({ multi: false });
        await expect(service.quote({ items: twoItems.items } as never, 'buyer-1')).rejects.toMatchObject({
            code: PAYMENTS_ERROR_CODES.MULTI_ITEM_DISABLED,
        });
    });

    it('a single line of one unit always works, switch or not', async () => {
        const { service } = build({ multi: false });
        await expect(
            service.checkout({ items: [{ productId: P1, quantity: 1 }], termsAccepted: true, gateway: 'STRIPE' } as never, 'buyer-1'),
        ).resolves.toMatchObject({ orderId: 'o1' });
    });
});

describe('quote: a basket', () => {
    it('prices each line, taxes each line, and totals them', async () => {
        const { service, tax } = build();
        const q = await service.quote({ items: twoItems.items } as never, 'buyer-1');

        expect(q.lines).toHaveLength(2);
        expect(q.lines[0]).toMatchObject({ quantity: 2, unitPrice: '100.00', lineSubtotal: '200.00', lineTotal: '200.00' });
        expect(q.lines[1]).toMatchObject({ quantity: 1, unitPrice: '250.50', lineSubtotal: '250.50' });
        expect(q.totals).toMatchObject({ subtotal: '450.50', shippingAmount: '0.00', discountAmount: '0.00', totalAmount: '450.50' });
        // Tax is computed independently on each line's whole price, then summed.
        expect(tax.estimate).toHaveBeenCalledWith(expect.objectContaining({ productId: P1, unitPrice: '200.00' }));
        expect(tax.estimate).toHaveBeenCalledWith(expect.objectContaining({ productId: P2, unitPrice: '250.50' }));
        const taxSum = q.lines.reduce((s, l) => s + Math.round(Number(l.taxAmount) * 100), 0);
        expect(Math.round(Number(q.totals.taxAmount) * 100)).toBe(taxSum);
    });

    it('quotes every line in the market of the first (one charge, one currency)', async () => {
        const { service, orders } = build();
        await service.quote({ items: twoItems.items } as never, 'buyer-1');
        const second = orders.quoteSale.mock.calls[1] as unknown as [{ productId: string; marketId: string | null }];
        expect(second[0]).toMatchObject({ productId: P2, marketId: 'm-in' });
    });

    it('asks each line for the units it needs, so "3 wanted, 2 free" shows as sold out', async () => {
        const { service, orders } = build();
        await service.quote({ items: twoItems.items } as never, 'buyer-1');
        expect(orders.quoteSale).toHaveBeenCalledWith(expect.objectContaining({ productId: P1, quantity: 2 }));
    });

    it('the basket is only as buyable as its worst line', async () => {
        const { service } = build({ sales: { [P2]: { availability: 'SOLD_OUT', unavailableReason: 'SOLD_OUT' } } });
        const q = await service.quote({ items: twoItems.items } as never, 'buyer-1');
        expect(q).toMatchObject({ availability: 'SOLD_OUT', unavailableReason: 'SOLD_OUT' });
        expect(q.lines.map((l) => l.availability)).toEqual(['IN_STOCK', 'SOLD_OUT']);
    });

    it('the top-level fields still describe the first line, one unit', async () => {
        const { service } = build();
        const q = await service.quote({ items: twoItems.items } as never, 'buyer-1');
        expect(q).toMatchObject({ productId: P1, unitPrice: '100.00', totalAmount: '450.50' });
    });

    it('an explicit market is used for every line', async () => {
        const { service, orders } = build();
        await service.quote({ items: twoItems.items, marketId: MARKET } as never, 'buyer-1');
        for (const call of orders.quoteSale.mock.calls) {
            expect((call as unknown as [{ marketId: string }])[0].marketId).toBe(MARKET);
        }
    });
});

describe('request validation', () => {
    const terms = { termsAccepted: true };

    it('accepts either items or a single productId', () => {
        expect(checkoutSchema.safeParse({ ...terms, items: [{ productId: P1 }] }).success).toBe(true);
        expect(checkoutSchema.safeParse({ ...terms, productId: P1 }).success).toBe(true);
    });

    it('rejects both, and neither', () => {
        expect(checkoutSchema.safeParse({ ...terms, items: [{ productId: P1 }], productId: P1 }).success).toBe(false);
        expect(checkoutSchema.safeParse({ ...terms }).success).toBe(false);
        expect(checkoutQuoteSchema.safeParse({}).success).toBe(false);
    });

    it('caps lines and the quantity of a line, and refuses an empty basket', () => {
        const many = Array.from({ length: 11 }, () => ({ productId: P1 }));
        expect(checkoutSchema.safeParse({ ...terms, items: many }).success).toBe(false);
        expect(checkoutSchema.safeParse({ ...terms, items: [{ productId: P1, quantity: 6 }] }).success).toBe(false);
        expect(checkoutSchema.safeParse({ ...terms, items: [{ productId: P1, quantity: 0 }] }).success).toBe(false);
        expect(checkoutSchema.safeParse({ ...terms, items: [] }).success).toBe(false);
    });

    it('still requires termsAccepted: true', () => {
        expect(checkoutSchema.safeParse({ items: [{ productId: P1 }] }).success).toBe(false);
    });

    it('turns either shape into lines, defaulting quantity to 1', () => {
        expect(basketLinesOf(checkoutSchema.parse({ ...terms, productId: P1, variantId: V2 }))).toEqual([
            { productId: P1, variantId: V2, quantity: 1 },
        ]);
        expect(basketLinesOf(checkoutSchema.parse({ ...terms, items: [{ productId: P1, quantity: 3 }] }))).toEqual([
            { productId: P1, variantId: null, quantity: 3 },
        ]);
    });
});

describe('quote: shipping per line', () => {
    const shipped = { [P1]: { shippingAmount: '60.00' }, [P2]: { shippingAmount: '100.00' } };

    it('shows each line its own shipping, adds it to the line total, and sums it into the basket', async () => {
        const { service } = build({ sales: shipped });
        const q = await service.quote({ items: twoItems.items } as never, 'buyer-1');

        expect(q.lines[0]).toMatchObject({ lineSubtotal: '200.00', shippingAmount: '60.00', lineTotal: '260.00' });
        expect(q.lines[1]).toMatchObject({ lineSubtotal: '250.50', shippingAmount: '100.00', lineTotal: '350.50' });
        expect(q.totals).toMatchObject({ subtotal: '450.50', shippingAmount: '160.00', totalAmount: '610.50' });
    });

    it('the lines add up to the total, and shipping is not taxed again', async () => {
        const { service } = build({ sales: shipped });
        const q = await service.quote({ items: twoItems.items } as never, 'buyer-1');
        const cents = (v: string) => Math.round(Number(v) * 100);
        expect(q.lines.reduce((n, l) => n + cents(l.lineTotal), 0)).toBe(cents(q.totals.totalAmount));
        expect(cents(q.totals.subtotal) + cents(q.totals.shippingAmount)).toBe(cents(q.totals.totalAmount));
    });

    it('the top-level shipping and total keep their meaning: first line shipping, whole-basket total', async () => {
        const { service } = build({ sales: shipped });
        const q = await service.quote({ items: twoItems.items } as never, 'buyer-1');
        expect(q).toMatchObject({ shippingAmount: '60.00', totalAmount: '610.50' });
    });

    it('a line with no shipping rate is free, and a quote with none at all totals the goods only', async () => {
        const { service } = build();
        const q = await service.quote({ items: twoItems.items } as never, 'buyer-1');
        expect(q.lines.map((l) => l.shippingAmount)).toEqual(['0.00', '0.00']);
        expect(q.totals).toMatchObject({ shippingAmount: '0.00', totalAmount: '450.50' });
    });

    it('a single-item quote with shipping charges what checkout will charge', async () => {
        const { service } = build({ sales: { [P1]: { shippingAmount: '45.00' } } });
        const q = await service.quote({ productId: P1, quantity: 1 } as never, 'buyer-1');
        expect(q).toMatchObject({ unitPrice: '100.00', shippingAmount: '45.00', totalAmount: '145.00' });
    });
});
