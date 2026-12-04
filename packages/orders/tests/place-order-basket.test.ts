import { Prisma } from '@hitbox/database';
import { basketKey, normaliseBasket } from '../src/domain/checkout-key';
import { OrderWriteRepository } from '../src/repository/order-write.repository';

/**
 * Placing an order for a basket. The database is faked, with a transaction that
 * behaves like the real one where it matters here: writes made inside it are
 * discarded if the callback throws. That is what "no partial reservations"
 * means, so the tests assert on what survives a failure.
 */

const NOW = new Date('2026-12-04T10:00:00Z');
const dec = (v: string) => new Prisma.Decimal(v);

interface DropFixture {
    org?: string | null;
    price?: string;
    markets?: string[];
    cogs?: string | null;
}

function build(opts: {
    drops: Record<string, DropFixture>;
    /** Free units per drop id, in serial order. */
    units: Record<string, string[]>;
    txError?: Error;
}) {
    const committed = { orders: [] as any[], lines: [] as any[], reservations: [] as any[], queries: [] as { sql: string; values: unknown[] }[] };

    const prisma = {
        drop: {
            findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
                const d = opts.drops[where.id];
                if (!d) return null;
                return {
                    id: where.id, name: `Drop ${where.id}`, status: 'ACTIVE', isActive: true, archivedAt: null,
                    organizationId: d.org === undefined ? 'org1' : d.org, releaseStart: null, releaseEnd: null,
                };
            }),
        },
        dropPrice: {
            findFirst: jest.fn(async ({ where }: { where: { dropId: string; marketId?: string } }) => {
                const d = opts.drops[where.dropId]!;
                const marketId = where.marketId ?? d.markets?.[0] ?? 'm1';
                return {
                    amount: dec(d.price ?? '100.00'), isFree: false, costOfGoods: d.cogs ? dec(d.cogs) : null,
                    marketId, market: { id: marketId, currency: 'INR' },
                };
            }),
            findMany: jest.fn(async ({ where }: { where: { dropId: string } }) =>
                (opts.drops[where.dropId]!.markets ?? ['m1']).map((marketId) => ({ marketId }))),
        },
        user: { findUnique: jest.fn(async () => ({ preferredMarketId: null })) },
        address: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
        warehouse: { findFirst: jest.fn(async () => null) },
        shippingRate: { findMany: jest.fn(async () => []) },
        marketCountry: { findMany: jest.fn(async () => []) },
        market: { findFirst: jest.fn(async () => null) },
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
            if (opts.txError) throw opts.txError;
            const staged = { orders: [] as any[], lines: [] as any[], reservations: [] as any[], queries: [] as any[] };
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
                    staged.queries.push({ sql: sql.sql, values: sql.values });
                    const productId = sql.values[0] as string;
                    const quantity = sql.values.find((v) => typeof v === 'number') as number;
                    // Units already taken by an earlier line of this same transaction are not free.
                    const free = (opts.units[productId] ?? []).filter((id) => !taken.has(id));
                    return free.slice(0, quantity).map((id) => ({ id }));
                }),
            };
            const result = await fn(tx);
            // Only reached when the callback did not throw: commit.
            committed.orders.push(...staged.orders);
            committed.lines.push(...staged.lines);
            committed.reservations.push(...staged.reservations);
            committed.queries.push(...staged.queries);
            return result;
        }),
    };
    return { repo: new OrderWriteRepository(prisma as never), prisma, committed };
}

const place = (repo: OrderWriteRepository, lines: { productId: string; variantId?: string | null; quantity: number }[], over: Record<string, unknown> = {}) =>
    repo.placeOrder({
        buyerId: 'buyer-1',
        lines: lines.map((l) => ({ productId: l.productId, variantId: l.variantId ?? null, quantity: l.quantity })),
        marketId: null, holdSeconds: 900, termsAccepted: true,
        shippingAddressId: null, billingAddressId: null, now: NOW, ...over,
    });

describe('placeOrder: a basket of several lines', () => {
    it('creates one order, one line per drop, and one hold per unit', async () => {
        const { repo, committed } = build({
            drops: { a: { price: '100.00' }, b: { price: '250.50' } },
            units: { a: ['a1', 'a2'], b: ['b1'] },
        });
        const placed = await place(repo, [{ productId: 'a', quantity: 2 }, { productId: 'b', quantity: 1 }]);

        expect(placed.amount.toFixed(2)).toBe('450.50'); // 2 × 100.00 + 250.50
        expect(placed.currency).toBe('INR');
        expect(committed.orders).toHaveLength(1);
        expect(committed.lines).toHaveLength(2);
        expect(committed.reservations).toHaveLength(3);
        expect(placed.lines.map((l) => l.skuIds)).toEqual([['a1', 'a2'], ['b1']]);
        // Every hold points at its own line.
        const lineByProduct = Object.fromEntries(committed.lines.map((l) => [l.productId, l.id]));
        expect(committed.reservations.map((r) => r.orderLineId).sort()).toEqual(
            [lineByProduct.a, lineByProduct.a, lineByProduct.b].sort(),
        );
    });

    it('the order total is the sum of the line totals, and lines carry their own price snapshot', async () => {
        const { repo, committed } = build({
            drops: { a: { price: '100.00' }, b: { price: '250.50' } },
            units: { a: ['a1', 'a2'], b: ['b1'] },
        });
        await place(repo, [{ productId: 'a', quantity: 2 }, { productId: 'b', quantity: 1 }]);

        const order = committed.orders[0];
        expect(order.amount.toFixed(2)).toBe('450.50');
        expect(order.subtotalAmount.toFixed(2)).toBe('450.50');
        const total = committed.lines.reduce((s: Prisma.Decimal, l: any) => s.plus(l.lineTotal), dec('0'));
        expect(total.toFixed(2)).toBe('450.50');
        const lineA = committed.lines.find((l: any) => l.productId === 'a');
        expect(lineA).toMatchObject({ quantity: 2, position: expect.any(Number) });
        expect(lineA.unitPrice.toFixed(2)).toBe('100.00');
        expect(lineA.subtotal.toFixed(2)).toBe('200.00');
    });

    it('the legacy single-item columns mirror the first line and count every unit', async () => {
        const { repo, committed } = build({
            drops: { a: {}, b: {} }, units: { a: ['a1', 'a2'], b: ['b1'] },
        });
        await place(repo, [{ productId: 'a', quantity: 2 }, { productId: 'b', quantity: 1 }]);
        const order = committed.orders[0];
        expect(order).toMatchObject({ productId: 'a', quantity: 3, skuId: null, status: 'PENDING_PAYMENT' });
    });

    it('picks units with FOR UPDATE SKIP LOCKED so concurrent checkouts never wait on or share a unit', async () => {
        const { repo, committed } = build({ drops: { a: {} }, units: { a: ['a1', 'a2', 'a3'] } });
        await place(repo, [{ productId: 'a', quantity: 3 }]);
        expect(committed.queries).toHaveLength(1);
        expect(committed.queries[0]!.sql).toMatch(/FOR UPDATE OF s SKIP LOCKED/);
        expect(committed.queries[0]!.values).toContain(3); // LIMIT quantity
    });

    it('is ALL OR NOTHING: when the second line is short, nothing at all is kept', async () => {
        const { repo, committed } = build({
            drops: { a: {}, b: {} }, units: { a: ['a1'], b: [] },
        });
        await expect(place(repo, [{ productId: 'a', quantity: 1 }, { productId: 'b', quantity: 1 }])).rejects.toMatchObject({
            statusCode: 409,
            code: 'ORDERS_OUT_OF_STOCK',
        });
        expect(committed.orders).toHaveLength(0);
        expect(committed.lines).toHaveLength(0);
        expect(committed.reservations).toHaveLength(0); // line a's hold was rolled back too
    });

    it('a partly available line fails the order and says how many were free', async () => {
        const { repo } = build({ drops: { a: {} }, units: { a: ['a1', 'a2'] } });
        await expect(place(repo, [{ productId: 'a', quantity: 4 }])).rejects.toMatchObject({
            code: 'ORDERS_OUT_OF_STOCK',
            details: { productId: 'a', requested: 4, available: 2 },
        });
    });

    it('two lines of the same drop (any variant and one variant) never take the same unit', async () => {
        const { repo, committed } = build({ drops: { a: {} }, units: { a: ['a1', 'a2'] } });
        // Same product, different variants: two lines, each one unit, from one shared pool.
        const placed = await place(repo, [
            { productId: 'a', variantId: 'v1', quantity: 1 },
            { productId: 'a', variantId: 'v2', quantity: 1 },
        ]);
        const skus = placed.lines.flatMap((l) => l.skuIds);
        expect(new Set(skus).size).toBe(2);
        expect(committed.reservations).toHaveLength(2);
    });

    it('merges duplicate drop+variant lines into one line with the summed quantity', async () => {
        const { repo, committed } = build({ drops: { a: {} }, units: { a: ['a1', 'a2', 'a3'] } });
        const placed = await place(repo, [{ productId: 'a', quantity: 1 }, { productId: 'a', quantity: 2 }]);
        expect(placed.lines).toHaveLength(1);
        expect(placed.lines[0]).toMatchObject({ quantity: 3 });
        expect(committed.lines).toHaveLength(1);
    });
});

describe('placeOrder: basket rules checked before anything is written', () => {
    it('refuses a basket that mixes organizations, without opening a transaction', async () => {
        const { repo, prisma } = build({
            drops: { a: { org: 'org1' }, b: { org: 'org2' } }, units: { a: ['a1'], b: ['b1'] },
        });
        await expect(place(repo, [{ productId: 'a', quantity: 1 }, { productId: 'b', quantity: 1 }])).rejects.toMatchObject({
            statusCode: 400,
            code: 'ORDERS_MIXED_ORGANIZATIONS',
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('prices every line in ONE market: the one all lines are sold in', async () => {
        const { repo, committed } = build({
            drops: { a: { markets: ['m1', 'm2'] }, b: { markets: ['m2'] } },
            units: { a: ['a1'], b: ['b1'] },
        });
        const placed = await place(repo, [{ productId: 'a', quantity: 1 }, { productId: 'b', quantity: 1 }]);
        expect(placed.marketId).toBe('m2');
        expect(committed.orders[0].marketId).toBe('m2');
    });

    it('refuses a basket whose items have no market in common', async () => {
        const { repo, prisma } = build({
            drops: { a: { markets: ['m1'] }, b: { markets: ['m2'] } },
            units: { a: ['a1'], b: ['b1'] },
        });
        await expect(place(repo, [{ productId: 'a', quantity: 1 }, { productId: 'b', quantity: 1 }])).rejects.toMatchObject({
            code: 'ORDERS_NO_PRICE',
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('an unknown drop in the basket is a 404 and nothing is held', async () => {
        const { repo, prisma } = build({ drops: { a: {} }, units: { a: ['a1'] } });
        await expect(place(repo, [{ productId: 'a', quantity: 1 }, { productId: 'ghost', quantity: 1 }])).rejects.toMatchObject({
            statusCode: 404,
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('an empty basket is refused', async () => {
        const { repo } = build({ drops: {}, units: {} });
        await expect(place(repo, [])).rejects.toMatchObject({ statusCode: 400 });
    });
});

describe('placeOrder: retries and idempotency', () => {
    it('stores a fingerprint of the basket and the optional client key on the order', async () => {
        const { repo, committed } = build({ drops: { a: {} }, units: { a: ['a1'] } });
        await place(repo, [{ productId: 'a', quantity: 1 }], { clientRequestKey: 'key-123', marketId: 'm1' });
        const order = committed.orders[0];
        expect(order.clientRequestKey).toBe('key-123');
        expect(order.checkoutKey).toBe(basketKey([{ productId: 'a', variantId: null, quantity: 1 }], 'm1'));
    });

    it('a raced duplicate client key is reported as CHECKOUT_KEY_REUSED, not a 500', async () => {
        const error = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002', clientVersion: 'test', meta: { target: ['buyerId', 'clientRequestKey'] },
        });
        const { repo } = build({ drops: { a: {} }, units: { a: ['a1'] }, txError: error });
        await expect(place(repo, [{ productId: 'a', quantity: 1 }], { clientRequestKey: 'k' })).rejects.toMatchObject({
            statusCode: 409,
            code: 'ORDERS_CHECKOUT_KEY_REUSED',
        });
    });
});

describe('basketKey / normaliseBasket', () => {
    const a = { productId: 'a', variantId: null, quantity: 1 };
    const b = { productId: 'b', variantId: 'v', quantity: 2 };

    it('is the same whatever order the app sent the lines in', () => {
        expect(basketKey([a, b], 'm1')).toBe(basketKey([b, a], 'm1'));
    });

    it('changes with quantity, variant or market', () => {
        const base = basketKey([a, b], 'm1');
        expect(basketKey([a, { ...b, quantity: 3 }], 'm1')).not.toBe(base);
        expect(basketKey([a, { ...b, variantId: 'w' }], 'm1')).not.toBe(base);
        expect(basketKey([a, b], 'm2')).not.toBe(base);
        expect(basketKey([a, b], null)).not.toBe(base);
    });

    it('treats a split line and its merged form as the same basket', () => {
        expect(basketKey([a, { ...a, quantity: 2 }], 'm1')).toBe(basketKey([{ ...a, quantity: 3 }], 'm1'));
        expect(normaliseBasket([a, { ...a, quantity: 2 }])).toEqual([{ ...a, quantity: 3 }]);
    });
});
