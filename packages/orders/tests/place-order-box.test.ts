import { Prisma } from '@hitbox/database';
import { basketKey, normaliseBasket, partsKeyOf } from '../src/domain/checkout-key';
import { splitGroupPrice } from '../src/domain/group-price';
import { OrderWriteRepository } from '../src/repository/order-write.repository';

/**
 * Boxes (group drops): one box in the basket becomes one order line per part,
 * priced from the box price, shipped once, and capped by the box's own supply.
 * docs/products/group-drops.md. The database is faked like place-order-basket.test.ts:
 * writes inside the transaction are dropped if it throws.
 */

const NOW = new Date('2026-12-17T10:00:00Z');
const dec = (v: string) => new Prisma.Decimal(v);

interface DropFixture {
    kind?: 'SINGLE' | 'GROUP';
    price?: string | null;
    totalSupply?: number;
    variants?: string[];
}

function build(opts: {
    drops: Record<string, DropFixture>;
    /** Box id → its parts. */
    groups?: Record<string, { childId: string; quantity: number }[]>;
    /** Free units per "drop" or "drop:variant", in serial order. */
    units: Record<string, string[]>;
    /** Boxes already taken, per box id. */
    taken?: Record<string, number>;
    /** A shipping rate for this drop id (flat 50.00). */
    shipFor?: string;
}) {
    const committed = { orders: [] as any[], lines: [] as any[], reservations: [] as any[] };
    const row = (id: string) => {
        const d = opts.drops[id]!;
        return {
            id, name: `Drop ${id}`, status: 'ACTIVE', isActive: true, archivedAt: null, organizationId: 'org1',
            category: null, collectionId: null, artistId: null, releaseStart: null, releaseEnd: null,
            kind: d.kind ?? 'SINGLE', totalSupply: d.totalSupply ?? 100,
        };
    };
    const prisma = {
        drop: { findUnique: jest.fn(async ({ where }: any) => (opts.drops[where.id] ? row(where.id) : null)) },
        dropGroupItem: {
            findMany: jest.fn(async ({ where }: any) =>
                (opts.groups?.[where.groupId] ?? []).map((p) => ({
                    quantity: p.quantity,
                    child: {
                        id: p.childId, name: `Drop ${p.childId}`, isActive: true, archivedAt: null,
                        dropVariants: (opts.drops[p.childId]?.variants ?? []).map((id) => ({ id })),
                    },
                }))),
        },
        dropPrice: {
            findFirst: jest.fn(async ({ where }: any) => {
                const d = opts.drops[where.dropId]!;
                if (d.price === null) return null;
                const marketId = where.marketId ?? 'm1';
                return {
                    amount: dec(d.price ?? '100.00'), isFree: false, costOfGoods: null,
                    marketId, market: { id: marketId, currency: 'INR' },
                };
            }),
            findMany: jest.fn(async () => [{ marketId: 'm1' }]),
        },
        user: { findUnique: jest.fn(async () => ({ preferredMarketId: null })) },
        address: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
        warehouse: { findFirst: jest.fn(async () => null) },
        shippingRate: {
            findMany: jest.fn(async () => opts.shipFor
                ? [{
                    id: 'rate1', marketId: 'm1', warehouseId: null, providerName: 'Delhivery', productId: opts.shipFor,
                    category: null, amount: dec('50.00'), perUnit: false, priority: 0,
                }]
                : []),
        },
        marketCountry: { findMany: jest.fn(async () => []) },
        market: { findFirst: jest.fn(async () => null) },
        // The quote reads outside a transaction.
        sku: {
            count: jest.fn(async ({ where, take }: any) => {
                const pool = opts.units[where.variantId ? `${where.productId}:${where.variantId}` : where.productId] ?? [];
                return Math.min(pool.length, take ?? pool.length);
            }),
        },
        $queryRaw: jest.fn(async (sql: Prisma.Sql) => [{ boxes: opts.taken?.[sql.values[0] as string] ?? 0 }]),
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
                    if (sql.sql.includes('SUM(g.qty)')) {
                        return [{ boxes: opts.taken?.[sql.values[0] as string] ?? 0 }];
                    }
                    if (!sql.sql.includes('FOR UPDATE OF s')) return []; // the box row lock
                    const productId = sql.values[0] as string;
                    const variantId = sql.sql.includes('"variantId" =') ? (sql.values[1] as string) : null;
                    const quantity = sql.values.find((v) => typeof v === 'number') as number;
                    const pool = opts.units[variantId ? `${productId}:${variantId}` : productId] ?? [];
                    return pool.filter((id) => !taken.has(id)).slice(0, quantity).map((id) => ({ id }));
                }),
            };
            const result = await fn(tx);
            committed.orders.push(...staged.orders);
            committed.lines.push(...staged.lines);
            committed.reservations.push(...staged.reservations);
            return result;
        }),
    };
    return { repo: new OrderWriteRepository(prisma as never), committed };
}

const place = (
    repo: OrderWriteRepository,
    lines: { productId: string; quantity: number; variantId?: string | null; parts?: { productId: string; variantId: string | null }[] }[],
) =>
    repo.placeOrder({
        buyerId: 'buyer-1',
        lines: lines.map((l) => ({ ...l, variantId: l.variantId ?? null })),
        marketId: null, holdSeconds: 900, termsAccepted: true,
        shippingAddressId: null, billingAddressId: null, now: NOW,
    });

/** A box of one T-shirt (sizes M, L; ₹800) and one key-chain (₹200), sold for ₹900. */
const teeAndKeychain = (over: { taken?: number; teeUnits?: string[]; keyUnits?: string[] } = {}) => build({
    drops: {
        box: { kind: 'GROUP', price: '900.00', totalSupply: 10 },
        tee: { price: '800.00', variants: ['M', 'L'] },
        key: { price: '200.00' },
    },
    groups: { box: [{ childId: 'tee', quantity: 1 }, { childId: 'key', quantity: 1 }] },
    units: { 'tee:M': over.teeUnits ?? ['tM1', 'tM2'], 'tee:L': ['tL1'], key: over.keyUnits ?? ['k1', 'k2'] },
    taken: { box: over.taken ?? 0 },
    shipFor: 'box',
});

describe('placeOrder: a box', () => {
    it('becomes one line per part, priced from the box price, tagged with the box', async () => {
        const { repo, committed } = teeAndKeychain();
        const placed = await place(repo, [{ productId: 'box', quantity: 1, parts: [{ productId: 'tee', variantId: 'M' }] }]);

        expect(committed.lines).toHaveLength(2);
        const tee = committed.lines.find((l: any) => l.productId === 'tee');
        const key = committed.lines.find((l: any) => l.productId === 'key');
        // 900 split 800:200 → 720 + 180.
        expect(tee.subtotal.toFixed(2)).toBe('720.00');
        expect(key.subtotal.toFixed(2)).toBe('180.00');
        expect(tee.variantId).toBe('M');
        expect(tee.groupDropId).toBe('box');
        expect(tee.groupKey).toBe(key.groupKey);
        expect(tee.groupQuantity).toBe(1);
        // The units come from the parts' own stock, with the picked size.
        expect(placed.lines.flatMap((l) => l.skuIds).sort()).toEqual(['k1', 'tM1']);
        expect(placed.lines.every((l) => l.group?.dropId === 'box')).toBe(true);
    });

    it('ships once: the box rate on its first part line, the rest free', async () => {
        const { repo, committed } = teeAndKeychain();
        const placed = await place(repo, [{ productId: 'box', quantity: 1, parts: [{ productId: 'tee', variantId: 'M' }] }]);

        const shipping = committed.lines.map((l: any) => l.shippingAmount.toFixed(2));
        expect(shipping).toEqual(['50.00', '0.00']);
        expect(placed.amount.toFixed(2)).toBe('950.00'); // 900 + one parcel
        expect(committed.orders[0].quantity).toBe(2); // units, not boxes
    });

    it('two boxes take two units of each part', async () => {
        const { repo, committed } = teeAndKeychain();
        await place(repo, [{ productId: 'box', quantity: 2, parts: [{ productId: 'tee', variantId: 'M' }] }]);

        expect(committed.lines.map((l: any) => l.quantity)).toEqual([2, 2]);
        expect(committed.lines.map((l: any) => l.subtotal.toFixed(2))).toEqual(['1440.00', '360.00']);
        expect(committed.reservations).toHaveLength(4);
        expect(committed.lines[0].groupQuantity).toBe(2);
    });

    it('refuses a box whose part with sizes has none picked', async () => {
        const { repo, committed } = teeAndKeychain();
        await expect(place(repo, [{ productId: 'box', quantity: 1 }])).rejects.toMatchObject({
            code: 'ORDERS_GROUP_VARIANT_REQUIRED',
        });
        expect(committed.orders).toHaveLength(0);
    });

    it('refuses a size that is not the part\'s own, and a pick for a drop not in the box', async () => {
        const { repo } = teeAndKeychain();
        await expect(place(repo, [{ productId: 'box', quantity: 1, parts: [{ productId: 'tee', variantId: 'XL' }] }]))
            .rejects.toMatchObject({ code: 'ORDERS_VARIANT_NOT_FOUND' });
        await expect(place(repo, [{
            productId: 'box', quantity: 1,
            parts: [{ productId: 'tee', variantId: 'M' }, { productId: 'other', variantId: 'x' }],
        }])).rejects.toMatchObject({ code: 'ORDERS_GROUP_PART_INVALID' });
    });

    it('refuses `parts` on a drop that is not a box', async () => {
        const { repo } = teeAndKeychain();
        await expect(place(repo, [{ productId: 'key', quantity: 1, parts: [{ productId: 'tee', variantId: 'M' }] }]))
            .rejects.toMatchObject({ code: 'ORDERS_GROUP_PART_INVALID' });
    });

    it('stops at the box cap and writes nothing', async () => {
        const { repo, committed } = teeAndKeychain({ taken: 10 });
        await expect(place(repo, [{ productId: 'box', quantity: 1, parts: [{ productId: 'tee', variantId: 'M' }] }]))
            .rejects.toMatchObject({ code: 'ORDERS_OUT_OF_STOCK', details: { productId: 'box', available: 0 } });
        expect(committed.orders).toHaveLength(0);
        expect(committed.reservations).toHaveLength(0);
    });

    it('a part that runs out rolls the whole box back', async () => {
        const { repo, committed } = teeAndKeychain({ keyUnits: [] });
        await expect(place(repo, [{ productId: 'box', quantity: 1, parts: [{ productId: 'tee', variantId: 'M' }] }]))
            .rejects.toMatchObject({ code: 'ORDERS_OUT_OF_STOCK', details: { productId: 'key' } });
        expect(committed.orders).toHaveLength(0);
        expect(committed.reservations).toHaveLength(0);
    });

    it('a box sits in a basket next to a normal drop', async () => {
        const { repo, committed } = build({
            drops: {
                box: { kind: 'GROUP', price: '900.00' },
                tee: { price: '800.00' },
                key: { price: '200.00' },
                poster: { price: '150.00' },
            },
            groups: { box: [{ childId: 'tee', quantity: 1 }, { childId: 'key', quantity: 1 }] },
            units: { tee: ['t1'], key: ['k1'], poster: ['p1'] },
        });
        const placed = await place(repo, [{ productId: 'box', quantity: 1 }, { productId: 'poster', quantity: 1 }]);
        expect(committed.lines).toHaveLength(3);
        expect(committed.lines.filter((l: any) => l.groupDropId === 'box')).toHaveLength(2);
        expect(committed.lines.find((l: any) => l.productId === 'poster').groupDropId).toBeNull();
        expect(placed.amount.toFixed(2)).toBe('1050.00');
    });
});

describe('quote: a box', () => {
    const quote = (repo: OrderWriteRepository, quantity: number, parts?: { productId: string; variantId: string | null }[]) =>
        repo.quote({ productId: 'box', variantId: null, marketId: null, quantity, parts: parts ?? null, now: NOW });

    it('prices the box, ships it once, and shows the split per part', async () => {
        const { repo } = teeAndKeychain();
        const q = await quote(repo, 1, [{ productId: 'tee', variantId: 'M' }]);
        expect(q.unitPrice.toFixed(2)).toBe('900.00');
        expect(q.shippingAmount.toFixed(2)).toBe('50.00');
        expect(q.availability).toBe('IN_STOCK');
        expect(q.parts?.map((p) => [p.productId, p.variantId, p.subtotal.toFixed(2)])).toEqual([
            ['tee', 'M', '720.00'],
            ['key', null, '180.00'],
        ]);
    });

    it('is as available as its scarcest part and its cap', async () => {
        const { repo } = teeAndKeychain({ teeUnits: ['tM1'] });
        const q = await quote(repo, 2, [{ productId: 'tee', variantId: 'M' }]);
        expect(q.availability).toBe('SOLD_OUT');
        expect(q.availableUnits).toBe(1);

        const capped = await quote(teeAndKeychain({ taken: 10 }).repo, 1, [{ productId: 'tee', variantId: 'M' }]);
        expect(capped).toMatchObject({ availability: 'SOLD_OUT', availableUnits: 0 });
    });
});

describe('splitGroupPrice', () => {
    const sum = (shares: { shareMinor: number }[]) => shares.reduce((s, x) => s + x.shareMinor, 0);

    it('splits by the parts\' own prices and adds up exactly', () => {
        const shares = splitGroupPrice(90000, [{ quantity: 1, unitMinor: 80000 }, { quantity: 1, unitMinor: 20000 }]);
        expect(shares.map((s) => s.shareMinor)).toEqual([72000, 18000]);
    });

    it('splits equally per unit when no part has a price', () => {
        const shares = splitGroupPrice(1000, [{ quantity: 1, unitMinor: null }, { quantity: 3, unitMinor: null }]);
        expect(shares.map((s) => s.shareMinor)).toEqual([250, 750]);
    });

    it('a part with no price counts at the average of the priced ones', () => {
        const shares = splitGroupPrice(30000, [{ quantity: 1, unitMinor: 10000 }, { quantity: 1, unitMinor: null }, { quantity: 1, unitMinor: 20000 }]);
        expect(shares.map((s) => s.shareMinor)).toEqual([6667, 10000, 13333]);
        expect(sum(shares)).toBe(30000);
    });

    it('keeps a multi-unit part divisible by its units, the odd minor unit going to a single', () => {
        const shares = splitGroupPrice(1001, [{ quantity: 2, unitMinor: 100 }, { quantity: 1, unitMinor: 100 }]);
        expect(sum(shares)).toBe(1001);
        expect(shares[0]!.shareMinor % 2).toBe(0);
        expect(shares.every((s) => s.exact)).toBe(true);
    });

    it('when no part has a single unit, the leftover lands on the first part and is flagged', () => {
        const shares = splitGroupPrice(1001, [{ quantity: 2, unitMinor: 100 }, { quantity: 2, unitMinor: 100 }]);
        expect(sum(shares)).toBe(1001);
        expect(shares[0]!.exact).toBe(false);
        expect(shares[1]!.exact).toBe(true);
    });
});

describe('basket key with box picks', () => {
    it('the same box with the same picks in any order has one key; other sizes another', () => {
        const a = [{ productId: 'box', variantId: null, quantity: 1, parts: [{ productId: 'tee', variantId: 'M' }, { productId: 'cap', variantId: 'S' }] }];
        const b = [{ productId: 'box', variantId: null, quantity: 1, parts: [{ productId: 'cap', variantId: 'S' }, { productId: 'tee', variantId: 'M' }] }];
        const c = [{ productId: 'box', variantId: null, quantity: 1, parts: [{ productId: 'tee', variantId: 'L' }, { productId: 'cap', variantId: 'S' }] }];
        expect(basketKey(a, 'm1')).toBe(basketKey(b, 'm1'));
        expect(basketKey(a, 'm1')).not.toBe(basketKey(c, 'm1'));
    });

    it('a basket with no box keeps the key it had before boxes', () => {
        const plain = [{ productId: 'p', variantId: null, quantity: 1 }];
        expect(basketKey(plain, 'm1')).toBe(basketKey([{ ...plain[0]!, parts: [] }], 'm1'));
    });

    it('two sizes of one box stay two lines; the same pick merges', () => {
        const lines = normaliseBasket([
            { productId: 'box', variantId: null, quantity: 1, parts: [{ productId: 'tee', variantId: 'M' }] },
            { productId: 'box', variantId: null, quantity: 1, parts: [{ productId: 'tee', variantId: 'L' }] },
            { productId: 'box', variantId: null, quantity: 2, parts: [{ productId: 'tee', variantId: 'M' }] },
        ]);
        expect(lines.map((l) => [partsKeyOf(l.parts), l.quantity])).toEqual([['tee=L', 1], ['tee=M', 3]]);
    });
});
