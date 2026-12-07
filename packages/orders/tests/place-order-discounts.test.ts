import { Prisma } from '@hitbox/database';
import { OrderWriteRepository } from '../src/repository/order-write.repository';
import type { DiscountQuote, IDiscountPricing } from '../src/domain/interfaces/discount-pricing.interface';
import { netUnitPrice } from '../src/domain/line-discount';

/**
 * Discounts at checkout: the amount the card is charged, what is frozen on each line,
 * and the coupon's life (reserved with the order, redeemed on payment, released on
 * cancel). The database and the discounts module are faked.
 */

const NOW = new Date('2026-12-07T10:00:00Z');
const dec = (v: string) => new Prisma.Decimal(v);

const GST18 = { taxType: 'GST' as const, taxRate: '18.000', hsnCode: '6109', configurationId: 'cfg-18' };

function build(opts: {
    prices: Record<string, string>;
    shipping?: string;
    quote?: (input: Parameters<IDiscountPricing['quote']>[0]) => Promise<DiscountQuote>;
    reserve?: jest.Mock;
}) {
    const committed = { orders: [] as any[], lines: [] as any[] };
    const discounts = {
        quote: jest.fn(opts.quote ?? (async () => ({ totalMinor: 0, shippingWaivedMinor: 0, perLine: [], plan: null }))),
        reserve: opts.reserve ?? jest.fn(async () => undefined),
        redeem: jest.fn(async () => undefined),
        release: jest.fn(async () => undefined),
    };
    const prisma = {
        drop: {
            findUnique: jest.fn(async ({ where }: { where: { id: string } }) => ({
                id: where.id, name: where.id, status: 'ACTIVE', isActive: true, archivedAt: null,
                organizationId: 'org1', category: null, collectionId: 'col-1', artistId: 'art-1',
                releaseStart: null, releaseEnd: null,
            })),
        },
        dropPrice: {
            findFirst: jest.fn(async ({ where }: { where: { dropId: string } }) => ({
                amount: dec(opts.prices[where.dropId]!), isFree: false, costOfGoods: null,
                marketId: 'm1', market: { id: 'm1', currency: 'INR' },
            })),
            findMany: jest.fn(async () => [{ marketId: 'm1' }]),
        },
        user: { findUnique: jest.fn(async () => ({ preferredMarketId: null })) },
        address: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
        market: { findFirst: jest.fn(async () => null) },
        warehouse: { findFirst: jest.fn(async () => ({ id: 'w1' })) },
        marketCountry: { findMany: jest.fn(async () => [{ countryCode: 'IN' }]) },
        shippingRate: {
            findMany: jest.fn(async () => opts.shipping
                ? [{ id: 'r1', marketId: 'm1', warehouseId: null, providerName: 'D', productId: null, category: null,
                    amount: dec(opts.shipping), perUnit: false, priority: 0 }]
                : []),
        },
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
            const staged = { orders: [] as any[], lines: [] as any[] };
            const tx = {
                order: { create: jest.fn(async ({ data }: any) => { staged.orders.push(data); return data; }) },
                orderLine: { create: jest.fn(async ({ data }: any) => { staged.lines.push(data); return data; }) },
                orderStatusHistory: { create: jest.fn(async () => ({})) },
                inventoryReservation: { create: jest.fn(async ({ data }: any) => data), groupBy: jest.fn(async () => []) },
                address: { findFirst: jest.fn(async () => null) },
                orderAddress: { create: jest.fn(async () => ({})) },
                $queryRaw: jest.fn(async () => [{ id: `sku-${Math.random()}` }]),
            };
            const result = await fn(tx);
            committed.orders.push(...staged.orders);
            committed.lines.push(...staged.lines);
            return result;
        }),
    };
    const lineTax = {
        quoteLines: jest.fn(async (input: { lines: { unitPrice: string; quantity: number }[] }) =>
            input.lines.map((l) => {
                const total = dec(l.unitPrice).times(l.quantity);
                return { ...GST18, taxAmount: total.minus(total.div('1.18')).toDecimalPlaces(2).toFixed(2) };
            })),
    };
    const repo = new OrderWriteRepository(prisma as never, { lineTax: lineTax as never, discounts: discounts as never });
    return { repo, committed, discounts, prisma };
}

const place = (repo: OrderWriteRepository, lines: { productId: string; quantity: number }[], over: Record<string, unknown> = {}) =>
    repo.placeOrder({
        buyerId: 'buyer-1',
        lines: lines.map((l) => ({ productId: l.productId, variantId: null, quantity: l.quantity })),
        marketId: null, holdSeconds: 900, termsAccepted: true,
        shippingAddressId: null, billingAddressId: null, now: NOW, ...over,
    });

/** A quote that takes `item` minor units off the first line and waives `ship` of its shipping. */
const takeOff = (item: number, ship = 0) => async (input: Parameters<IDiscountPricing['quote']>[0]): Promise<DiscountQuote> => ({
    totalMinor: item,
    shippingWaivedMinor: ship,
    perLine: input.lines.map((l, i) => ({ lineId: l.lineId, amountMinor: i === 0 ? item : 0, shippingMinor: i === 0 ? ship : 0 })),
    plan: { marker: 'plan' },
});

describe('placeOrder with a discount', () => {
    it('charges the discounted total, and freezes the discount and the re-computed tax on the line', async () => {
        const { repo, committed, discounts } = build({ prices: { tee: '1000.00' }, quote: takeOff(100_00) });
        const placed = await place(repo, [{ productId: 'tee', quantity: 1 }], { couponCode: 'SAVE10' });

        expect(placed.amount.toFixed(2)).toBe('900.00');
        const line = committed.lines[0];
        expect(line.subtotal.toFixed(2)).toBe('1000.00');
        expect(line.discountAmount.toFixed(2)).toBe('100.00');
        expect(line.lineTotal.toFixed(2)).toBe('900.00');
        // tax is on what is paid for the goods: 900 inclusive of 18% = 137.29, not 152.54 on 1000
        expect(line.taxAmount.toFixed(2)).toBe('137.29');
        expect(line.snapshot.discount).toEqual({ itemAmount: '100.00', shippingWaived: '0.00' });
        expect(committed.orders[0].discountAmount.toFixed(2)).toBe('100.00');
        expect(committed.orders[0].amount.toFixed(2)).toBe('900.00');
        expect(discounts.quote.mock.calls[0]![0]).toMatchObject({ couponCode: 'SAVE10', marketId: 'm1', currency: 'INR' });
    });

    it('reserves the coupon inside the order transaction, with the order id and the hold expiry', async () => {
        const { repo, discounts } = build({ prices: { tee: '1000.00' }, quote: takeOff(50_00) });
        const placed = await place(repo, [{ productId: 'tee', quantity: 1 }], { couponCode: 'SAVE5' });
        expect(discounts.reserve).toHaveBeenCalledTimes(1);
        const input = discounts.reserve.mock.calls[0]![1];
        expect(input).toMatchObject({ orderId: placed.orderId, buyerId: 'buyer-1', currency: 'INR' });
        expect(input.expiresAt).toEqual(new Date(NOW.getTime() + 900_000));
    });

    it('with nothing to take off, no reservation is made and the order is unchanged', async () => {
        const { repo, committed, discounts } = build({ prices: { tee: '1000.00' } });
        const placed = await place(repo, [{ productId: 'tee', quantity: 1 }]);
        expect(placed.amount.toFixed(2)).toBe('1000.00');
        expect(discounts.reserve).not.toHaveBeenCalled();
        expect(committed.lines[0].discountAmount.toFixed(2)).toBe('0.00');
        expect(committed.lines[0].snapshot.discount).toBeNull();
    });

    it('a rejected coupon fails the checkout before anything is written', async () => {
        const rejected = Object.assign(new Error('expired'), { statusCode: 400, code: 'COUPON_EXPIRED' });
        const { repo, committed, prisma } = build({ prices: { tee: '1000.00' }, quote: async () => { throw rejected; } });
        await expect(place(repo, [{ productId: 'tee', quantity: 1 }], { couponCode: 'OLD' })).rejects.toMatchObject({ code: 'COUPON_EXPIRED' });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(committed.orders).toHaveLength(0);
    });

    it('a limit lost to a concurrent buyer at reserve time rolls the whole order back', async () => {
        const lost = Object.assign(new Error('fully redeemed'), { statusCode: 400, code: 'COUPON_USAGE_LIMIT_REACHED' });
        const reserve = jest.fn(async () => { throw lost; });
        const { repo, committed } = build({ prices: { tee: '1000.00' }, quote: takeOff(100_00), reserve });
        await expect(place(repo, [{ productId: 'tee', quantity: 1 }], { couponCode: 'LAST' })).rejects.toMatchObject({ code: 'COUPON_USAGE_LIMIT_REACHED' });
        // nothing committed: the fake transaction only keeps rows when the callback finishes
        expect(committed.orders).toHaveLength(0);
        expect(committed.lines).toHaveLength(0);
    });

    it('free shipping counts as discount on the line but not as a price cut on the goods', async () => {
        const { repo, committed } = build({ prices: { tee: '1000.00' }, shipping: '80.00', quote: takeOff(0, 80_00) });
        const placed = await place(repo, [{ productId: 'tee', quantity: 1 }], { couponCode: 'SHIPFREE' });
        const line = committed.lines[0];
        expect(line.shippingAmount.toFixed(2)).toBe('80.00');
        expect(line.discountAmount.toFixed(2)).toBe('80.00');
        expect(line.lineTotal.toFixed(2)).toBe('1000.00');
        expect(line.taxAmount.toFixed(2)).toBe('152.54'); // tax on the goods is unchanged
        expect(line.snapshot.discount).toEqual({ itemAmount: '0.00', shippingWaived: '80.00' });
        expect(placed.amount.toFixed(2)).toBe('1000.00');
    });

    it('a discount that would make the order free is refused (Stripe cannot charge nothing)', async () => {
        const { repo, committed } = build({ prices: { tee: '1000.00' }, quote: takeOff(1000_00) });
        await expect(place(repo, [{ productId: 'tee', quantity: 1 }], { couponCode: 'FREE' }))
            .rejects.toMatchObject({ code: 'DISCOUNT_COVERS_TOTAL' });
        expect(committed.orders).toHaveLength(0);
    });

    it('the discount of a multi-line basket is spread by the quote, and the order total is the sum of the lines', async () => {
        const { repo, committed } = build({
            prices: { a: '1000.00', b: '2000.00' },
            quote: async (input) => ({
                totalMinor: 300_00, shippingWaivedMinor: 0, plan: null,
                perLine: input.lines.map((l) => ({ lineId: l.lineId, amountMinor: l.subtotalMinor === 100000 ? 100_00 : 200_00, shippingMinor: 0 })),
            }),
        });
        const placed = await place(repo, [{ productId: 'a', quantity: 1 }, { productId: 'b', quantity: 1 }], { couponCode: 'TEN' });
        expect(placed.amount.toFixed(2)).toBe('2700.00');
        const sum = committed.lines.reduce((s, l) => s.plus(l.lineTotal), dec('0'));
        expect(sum.toFixed(2)).toBe('2700.00');
    });
});

describe('what the buyer paid per unit', () => {
    it('is (subtotal - item discount) / quantity, so royalty is on the discounted price', () => {
        const line = {
            unitPrice: dec('1000.00'), subtotal: dec('3000.00'), quantity: 3,
            snapshot: { discount: { itemAmount: '300.00', shippingWaived: '0.00' } },
        };
        expect(netUnitPrice(line as never).toFixed(2)).toBe('900.00');
    });
    it('is the unit price when nothing was taken off', () => {
        const line = { unitPrice: dec('1000.00'), subtotal: dec('1000.00'), quantity: 1, snapshot: null };
        expect(netUnitPrice(line as never).toFixed(2)).toBe('1000.00');
    });
    it('ignores waived shipping: free shipping does not change the price of the goods', () => {
        const line = {
            unitPrice: dec('1000.00'), subtotal: dec('1000.00'), quantity: 1,
            snapshot: { discount: { itemAmount: '0.00', shippingWaived: '80.00' } },
        };
        expect(netUnitPrice(line as never).toFixed(2)).toBe('1000.00');
    });
});

describe('the coupon follows the order', () => {
    function lifecycle() {
        const discounts = {
            quote: jest.fn(), reserve: jest.fn(),
            redeem: jest.fn(async () => undefined), release: jest.fn(async () => undefined),
        };
        const tx = {
            order: { updateMany: jest.fn(async () => ({ count: 1 })) },
            orderStatusHistory: { create: jest.fn(async () => ({})) },
            inventoryReservation: { updateMany: jest.fn(async () => ({ count: 1 })) },
        };
        const prisma = { $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)) };
        return { repo: new OrderWriteRepository(prisma as never, { discounts: discounts as never }), discounts, tx };
    }

    it('payment failure releases the coupon', async () => {
        const { repo, discounts } = lifecycle();
        expect(await repo.markFailed({ orderId: 'o1', reason: 'card_declined' })).toBe(true);
        expect(discounts.release).toHaveBeenCalledWith(expect.anything(), 'o1', 'PAYMENT_FAILED', expect.any(Date));
        expect(discounts.redeem).not.toHaveBeenCalled();
    });

    it('cancelling or expiring an unpaid order releases the coupon', async () => {
        const { repo, discounts } = lifecycle();
        expect(await repo.cancelUnpaid({ orderId: 'o1', now: NOW, source: 'CHECKOUT_SWEEP' })).toBe(true);
        expect(discounts.release).toHaveBeenCalledWith(expect.anything(), 'o1', 'CHECKOUT_SWEEP', NOW);
    });

    it('an order that was already settled or cancelled releases nothing (a redeemed coupon stays redeemed)', async () => {
        const { repo, discounts, tx } = lifecycle();
        tx.order.updateMany.mockResolvedValueOnce({ count: 0 });
        expect(await repo.cancelUnpaid({ orderId: 'o1', now: NOW, source: 'ADMIN' })).toBe(false);
        tx.order.updateMany.mockResolvedValueOnce({ count: 0 });
        expect(await repo.markFailed({ orderId: 'o1', reason: 'late' })).toBe(false);
        expect(discounts.release).not.toHaveBeenCalled();
    });
});
