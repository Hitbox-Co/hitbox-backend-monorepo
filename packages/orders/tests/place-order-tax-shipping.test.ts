import { Prisma } from '@hitbox/database';
import { OrderWriteRepository } from '../src/repository/order-write.repository';

/**
 * Placing an order freezes each line's tax and shipping onto the line, and the
 * order's totals are the sums. The database and the tax quoter are faked.
 */

const NOW = new Date('2026-12-04T10:00:00Z');
const dec = (v: string) => new Prisma.Decimal(v);

interface DropFixture { price: string; category?: string | null; org?: string | null }
interface RateFixture {
    id: string; warehouseId?: string | null; productId?: string | null; category?: string | null;
    amount: string; perUnit?: boolean; priority?: number; providerName?: string;
}

function build(opts: {
    drops: Record<string, DropFixture>;
    units: Record<string, string[]>;
    rates?: RateFixture[];
    warehouse?: { id: string } | null;
    /** Per product id: the tax the quoter returns. */
    tax?: Record<string, { taxType: 'GST' | 'SALES_TAX' | 'EXEMPT' | null; taxRate: string; taxAmount: string; hsnCode: string | null; configurationId: string | null }>;
    withLineTax?: boolean;
    billing?: { countryCode: string; state: string | null } | null;
}) {
    const committed = { orders: [] as any[], lines: [] as any[], reservations: [] as any[] };
    const quoteLines = jest.fn(async (input: { lines: { productId: string }[] }) =>
        input.lines.map((l) => opts.tax?.[l.productId] ?? { taxType: null, taxRate: '0.000', taxAmount: '0.00', hsnCode: null, configurationId: null }));
    const shippingFindMany = jest.fn(async () =>
        (opts.rates ?? []).map((r) => ({
            id: r.id, marketId: 'm1', warehouseId: r.warehouseId ?? null, providerName: r.providerName ?? 'Delhivery',
            productId: r.productId ?? null, category: r.category ?? null, amount: dec(r.amount),
            perUnit: r.perUnit ?? false, priority: r.priority ?? 0,
        })));
    const prisma = {
        drop: {
            findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
                const d = opts.drops[where.id];
                if (!d) return null;
                return {
                    id: where.id, name: `Drop ${where.id}`, status: 'ACTIVE', isActive: true, archivedAt: null,
                    organizationId: d.org === undefined ? 'org1' : d.org, category: d.category ?? null,
                    releaseStart: null, releaseEnd: null,
                };
            }),
        },
        dropPrice: {
            findFirst: jest.fn(async ({ where }: { where: { dropId: string } }) => ({
                amount: dec(opts.drops[where.dropId]!.price), isFree: false, costOfGoods: null,
                marketId: 'm1', market: { id: 'm1', currency: 'INR' },
            })),
            findMany: jest.fn(async () => [{ marketId: 'm1' }]),
        },
        user: { findUnique: jest.fn(async () => ({ preferredMarketId: null })) },
        address: {
            findMany: jest.fn(async () => []),
            findFirst: jest.fn(async () => (opts.billing === undefined ? null : opts.billing)),
        },
        market: { findFirst: jest.fn(async () => null) },
        warehouse: { findFirst: jest.fn(async () => (opts.warehouse === undefined ? null : opts.warehouse)) },
        marketCountry: { findMany: jest.fn(async () => [{ countryCode: 'IN' }]) },
        shippingRate: { findMany: shippingFindMany },
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
            const staged = { orders: [] as any[], lines: [] as any[], reservations: [] as any[] };
            const taken = new Set<string>();
            const tx = {
                order: { create: jest.fn(async ({ data }: any) => { staged.orders.push(data); return data; }) },
                orderLine: { create: jest.fn(async ({ data }: any) => { staged.lines.push(data); return data; }) },
                orderStatusHistory: { create: jest.fn(async () => ({})) },
                inventoryReservation: {
                    create: jest.fn(async ({ data }: any) => { staged.reservations.push(data); taken.add(data.skuId); return data; }),
                    groupBy: jest.fn(async () => []),
                },
                address: { findFirst: jest.fn(async () => null) },
                orderAddress: { create: jest.fn(async () => ({})) },
                $queryRaw: jest.fn(async (sql: Prisma.Sql) => {
                    const productId = sql.values[0] as string;
                    const quantity = sql.values.find((v) => typeof v === 'number') as number;
                    return (opts.units[productId] ?? []).filter((id) => !taken.has(id)).slice(0, quantity).map((id) => ({ id }));
                }),
            };
            const result = await fn(tx);
            committed.orders.push(...staged.orders);
            committed.lines.push(...staged.lines);
            committed.reservations.push(...staged.reservations);
            return result;
        }),
    };
    const repo = new OrderWriteRepository(prisma as never, opts.withLineTax === false ? {} : { lineTax: { quoteLines } as never });
    return { repo, prisma, committed, quoteLines, shippingFindMany };
}

const place = (repo: OrderWriteRepository, lines: { productId: string; quantity: number }[], over: Record<string, unknown> = {}) =>
    repo.placeOrder({
        buyerId: 'buyer-1',
        lines: lines.map((l) => ({ productId: l.productId, variantId: null, quantity: l.quantity })),
        marketId: null, holdSeconds: 900, termsAccepted: true,
        shippingAddressId: null, billingAddressId: null, now: NOW, ...over,
    });

const GST12 = { taxType: 'GST' as const, taxRate: '12.000', hsnCode: '4911', configurationId: 'cfg-12' };
const GST18 = { taxType: 'GST' as const, taxRate: '18.000', hsnCode: '6109', configurationId: 'cfg-18' };

describe('placeOrder: tax is frozen onto each line', () => {
    const base = {
        drops: { poster: { price: '1120.00' }, tee: { price: '2499.00' } },
        units: { poster: ['s1', 's2'], tee: ['s3'] },
        tax: {
            poster: { ...GST12, taxAmount: '240.00' }, // 2 × 1120 inclusive of 12%
            tee: { ...GST18, taxAmount: '381.20' },
        },
    };

    it('stores each line\'s own rate, tax amount and HSN code, and a record of which tax rule gave it', async () => {
        const { repo, committed } = build(base);
        await place(repo, [{ productId: 'poster', quantity: 2 }, { productId: 'tee', quantity: 1 }]);

        const poster = committed.lines.find((l) => l.productId === 'poster');
        const tee = committed.lines.find((l) => l.productId === 'tee');
        expect(poster.taxRate.toFixed(3)).toBe('12.000');
        expect(poster.taxAmount.toFixed(2)).toBe('240.00');
        expect(poster.hsnCode).toBe('4911');
        expect(poster.snapshot.tax).toEqual({ taxType: 'GST', configurationId: 'cfg-12' });
        expect(tee.taxRate.toFixed(3)).toBe('18.000');
        expect(tee.taxAmount.toFixed(2)).toBe('381.20');
        expect(tee.snapshot.tax).toEqual({ taxType: 'GST', configurationId: 'cfg-18' });
    });

    it('asks the tax quoter once, with every line\'s unit price and quantity, in the order\'s currency', async () => {
        const { repo, quoteLines } = build(base);
        await place(repo, [{ productId: 'poster', quantity: 2 }, { productId: 'tee', quantity: 1 }]);

        expect(quoteLines).toHaveBeenCalledTimes(1);
        const input = quoteLines.mock.calls[0]![0] as { currency: string; lines: unknown[] };
        expect(input.currency).toBe('INR');
        expect(input.lines).toEqual([
            { productId: 'poster', unitPrice: '1120.00', quantity: 2 },
            { productId: 'tee', unitPrice: '2499.00', quantity: 1 },
        ]);
    });

    it('taxes in the billing address\'s country and state', async () => {
        const { repo, quoteLines } = build({ ...base, billing: { countryCode: 'IN', state: 'KA' } });
        await place(repo, [{ productId: 'tee', quantity: 1 }], { billingAddressId: 'addr-1' });
        expect(quoteLines).toHaveBeenCalledWith(expect.objectContaining({ countryCode: 'IN', stateCode: 'KA' }));
    });

    it('with no billing address the quoter falls back on the currency (country null)', async () => {
        const { repo, quoteLines } = build(base);
        await place(repo, [{ productId: 'tee', quantity: 1 }]);
        expect(quoteLines).toHaveBeenCalledWith(expect.objectContaining({ countryCode: null, stateCode: null }));
    });

    it('the order\'s tax is the sum of the lines\' tax, and tax is inside the price (it does not change the total)', async () => {
        const { repo, committed } = build(base);
        const placed = await place(repo, [{ productId: 'poster', quantity: 2 }, { productId: 'tee', quantity: 1 }]);

        const order = committed.orders[0];
        expect(order.taxAmount.toFixed(2)).toBe('621.20'); // 240.00 + 381.20
        expect(order.subtotalAmount.toFixed(2)).toBe('4739.00'); // 2 × 1120 + 2499
        expect(order.amount.toFixed(2)).toBe('4739.00'); // tax is not added on top
        expect(placed.amount.toFixed(2)).toBe('4739.00');
    });

    it('a line with no tax configured is stored with a zero rate and no snapshot of a rule', async () => {
        const { repo, committed } = build({ ...base, tax: { poster: { ...GST12, taxAmount: '240.00' } } });
        await place(repo, [{ productId: 'poster', quantity: 2 }, { productId: 'tee', quantity: 1 }]);
        const tee = committed.lines.find((l) => l.productId === 'tee');
        expect(tee.taxRate.toFixed(3)).toBe('0.000');
        expect(tee.taxAmount.toFixed(2)).toBe('0.00');
        expect(tee.snapshot.tax).toEqual({ taxType: null, configurationId: null });
    });

    it('without a tax quoter the lines carry no tax and the order still places', async () => {
        const { repo, committed } = build({ ...base, withLineTax: false });
        await place(repo, [{ productId: 'tee', quantity: 1 }]);
        expect(committed.lines[0].taxAmount.toFixed(2)).toBe('0.00');
        expect(committed.lines[0].snapshot.tax).toBeNull();
        expect(committed.orders[0].taxAmount.toFixed(2)).toBe('0.00');
    });
});

describe('placeOrder: shipping is worked out per line and added on top', () => {
    const drops = {
        poster: { price: '1000.00', category: 'POSTER' },
        figure: { price: '3000.00', category: 'FIGURE' },
    };
    const units = { poster: ['p1', 'p2', 'p3'], figure: ['f1'] };

    it('charges each line the rate for its own drop or category, independently', async () => {
        const { repo, committed } = build({
            drops, units, warehouse: { id: 'w1' },
            rates: [
                { id: 'poster-rate', category: 'poster', amount: '40.00', providerName: 'Delhivery' },
                { id: 'figure-rate', category: 'FIGURE', amount: '120.00', providerName: 'Blue Dart' },
            ],
        });
        await place(repo, [{ productId: 'poster', quantity: 1 }, { productId: 'figure', quantity: 1 }]);

        const poster = committed.lines.find((l) => l.productId === 'poster');
        const figure = committed.lines.find((l) => l.productId === 'figure');
        expect(poster.shippingAmount.toFixed(2)).toBe('40.00');
        expect(figure.shippingAmount.toFixed(2)).toBe('120.00');
        expect(poster.snapshot.shipping).toMatchObject({ rateId: 'poster-rate', providerName: 'Delhivery', warehouseId: 'w1' });
        expect(figure.snapshot.shipping).toMatchObject({ rateId: 'figure-rate', providerName: 'Blue Dart' });
    });

    it('a per-unit rate multiplies by the line\'s quantity, a flat rate does not', async () => {
        const perUnit = build({ drops, units, rates: [{ id: 'r', category: 'POSTER', amount: '15.00', perUnit: true }] });
        await place(perUnit.repo, [{ productId: 'poster', quantity: 3 }]);
        expect(perUnit.committed.lines[0].shippingAmount.toFixed(2)).toBe('45.00');

        const flat = build({ drops, units, rates: [{ id: 'r', category: 'POSTER', amount: '15.00', perUnit: false }] });
        await place(flat.repo, [{ productId: 'poster', quantity: 3 }]);
        expect(flat.committed.lines[0].shippingAmount.toFixed(2)).toBe('15.00');
    });

    it('shipping is on top of the tax-inclusive price: line total = subtotal + shipping', async () => {
        const { repo, committed } = build({ drops, units, rates: [{ id: 'r', category: 'POSTER', amount: '40.00' }] });
        await place(repo, [{ productId: 'poster', quantity: 2 }]);
        const line = committed.lines[0];
        expect(line.subtotal.toFixed(2)).toBe('2000.00');
        expect(line.lineTotal.toFixed(2)).toBe('2040.00');
    });

    it('the order totals are the sums, and the charge is subtotal + shipping', async () => {
        const { repo, committed } = build({
            drops, units,
            rates: [{ id: 'a', category: 'POSTER', amount: '40.00' }, { id: 'b', category: 'FIGURE', amount: '120.00' }],
        });
        const placed = await place(repo, [{ productId: 'poster', quantity: 1 }, { productId: 'figure', quantity: 1 }]);
        const order = committed.orders[0];
        expect(order.subtotalAmount.toFixed(2)).toBe('4000.00');
        expect(order.shippingAmount.toFixed(2)).toBe('160.00');
        expect(order.discountAmount).toBeUndefined(); // no discount engine: left at the column default
        expect(order.amount.toFixed(2)).toBe('4160.00');
        expect(placed.amount.toFixed(2)).toBe('4160.00');
        expect(placed.lines.map((l) => l.shippingAmount)).toHaveLength(2);
    });

    it('no matching rate means free shipping for that line, and no shipping snapshot', async () => {
        const { repo, committed } = build({ drops, units, rates: [{ id: 'r', category: 'FIGURE', amount: '120.00' }] });
        await place(repo, [{ productId: 'poster', quantity: 1 }]);
        const line = committed.lines[0];
        expect(line.shippingAmount.toFixed(2)).toBe('0.00');
        expect(line.snapshot.shipping).toBeNull();
        expect(line.warehouseId).toBeNull();
    });

    it('records the warehouse the line ships from when a rate applied', async () => {
        const { repo, committed } = build({ drops, units, warehouse: { id: 'w9' }, rates: [{ id: 'r', category: 'POSTER', amount: '40.00' }] });
        await place(repo, [{ productId: 'poster', quantity: 1 }]);
        expect(committed.lines[0].warehouseId).toBe('w9');
    });

    it('loads the market\'s rates once for the whole basket, not once per line', async () => {
        const { repo, shippingFindMany } = build({ drops, units });
        await place(repo, [{ productId: 'poster', quantity: 1 }, { productId: 'figure', quantity: 1 }]);
        expect(shippingFindMany).toHaveBeenCalledTimes(1);
    });

    it('tax and shipping together: the invoice-ready numbers add up', async () => {
        const { repo, committed } = build({
            drops, units,
            rates: [{ id: 'a', category: 'POSTER', amount: '40.00' }],
            tax: { poster: { ...GST12, taxAmount: '107.14' } }, // 1000 inclusive of 12%
        });
        await place(repo, [{ productId: 'poster', quantity: 1 }]);
        const line = committed.lines[0];
        expect(line.taxAmount.toFixed(2)).toBe('107.14');
        expect(line.lineTotal.toFixed(2)).toBe('1040.00'); // tax already inside the 1000.00
        expect(committed.orders[0].amount.toFixed(2)).toBe('1040.00');
    });
});
