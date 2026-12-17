import { describe, expect, it, jest } from '@jest/globals';
import { CheckoutService } from '../src/service/checkout.service';

/** The quote for a box: tax is each part's own, on its share. docs/products/group-drops.md. */

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;

describe('CheckoutService.quote: a box', () => {
    it('taxes each part with its own rules on its share, and adds them up', async () => {
        const orders = {
            quoteSale: jest.fn(async () => ({
                productId: 'box', variantId: null, marketId: 'm-in', currency: 'INR', unitPrice: '900.00',
                availability: 'IN_STOCK', unavailableReason: null, availableUnits: 1, shippingAmount: '50.00',
                parts: [
                    { productId: 'tee', variantId: 'M', quantity: 1, subtotal: '720.00' },
                    { productId: 'key', variantId: null, quantity: 1, subtotal: '180.00' },
                ],
            })),
        };
        // T-shirt at 5% GST, key-chain at 18%: tax inside a tax-inclusive price.
        const rate: Record<string, number> = { tee: 5, key: 18 };
        const tax = {
            estimate: jest.fn(async (input: { productId: string; unitPrice: string }) => {
                const gross = Number(input.unitPrice);
                const net = Math.round((gross / (1 + rate[input.productId]! / 100)) * 100) / 100;
                return {
                    countryCode: 'IN', stateCode: 'KA', taxType: 'GST', taxRate: rate[input.productId]!.toFixed(3),
                    subtotal: net.toFixed(2), taxAmount: (gross - net).toFixed(2), totalAmount: gross.toFixed(2),
                };
            }),
            taxedByDefault: jest.fn(async () => true),
        };
        const service = new CheckoutService({
            orders: orders as never, payments: {} as never, gatewayConfigs: {} as never,
            eventBus: { publish: jest.fn() } as never, logger: silentLogger, holdSeconds: 900,
            addresses: { resolveForCheckout: jest.fn(async () => ({ shipping: null, billing: { id: 'b1', countryCode: 'IN', state: 'KA' } })) } as never,
            tax: tax as never,
        });

        const quote = await service.quote(
            { items: [{ productId: 'box', quantity: 1, parts: [{ productId: 'tee', variantId: '11111111-1111-4111-8111-111111111111' }] }] } as never,
            'buyer-1',
        );

        expect(tax.estimate.mock.calls.map((c) => [c[0].productId, c[0].unitPrice])).toEqual([
            ['tee', '720.00'], ['key', '180.00'],
        ]);
        const line = quote.lines[0]!;
        // 720 at 5% → 34.29; 180 at 18% → 27.46.
        expect(line.taxAmount).toBe('61.75');
        expect(line.lineTotal).toBe('950.00');
        expect(line.parts).toHaveLength(2);
        expect(quote.totals.totalAmount).toBe('950.00');
        expect(orders.quoteSale).toHaveBeenCalledWith(expect.objectContaining({
            parts: [{ productId: 'tee', variantId: '11111111-1111-4111-8111-111111111111' }],
        }));
    });
});
