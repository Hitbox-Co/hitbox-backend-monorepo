import { Prisma } from '@hitbox/database';
import { OrderWriteRepository } from '../src/repository/order-write.repository';

/**
 * The refundable balance of a line and of its order, claimed before money moves.
 *
 * The database is faked, and the fake applies the same rule the SQL does: an UPDATE
 * only matches while `refundedAmount + amount <= lineTotal` (or `<= amount` for the
 * order). Its transaction restores the state if the callback throws, like a real
 * rollback. So these tests prove the TypeScript around the guard: which statements
 * run, in what order, what is rolled back, and what each outcome reports. The SQL
 * itself still needs a run against real Postgres.
 */

const dec = (v: string | number) => new Prisma.Decimal(v);

interface State {
    order: { amount: Prisma.Decimal; refundedAmount: Prisma.Decimal; status: string; shippedAt: Date | null; skuId: string | null };
    lines: Record<string, { orderId: string; lineTotal: Prisma.Decimal; refundedAmount: Prisma.Decimal; quantity: number }>;
    units: { id: string; orderLineId: string; skuId: string; claimId: string | null; reservationId: string | null; createdAt: Date }[];
    reservations: { id: string; orderId: string; skuId: string; status: string }[];
    history: Record<string, unknown>[];
    orderUpdates: Record<string, unknown>[];
}

function build(over: Partial<State> = {}) {
    const state: State = {
        order: { amount: dec('6000'), refundedAmount: dec('0'), status: 'DELIVERED', shippedAt: new Date('2026-12-01'), skuId: null },
        lines: {
            L1: { orderId: 'o1', lineTotal: dec('1000'), refundedAmount: dec('0'), quantity: 1 },
            L2: { orderId: 'o1', lineTotal: dec('2000'), refundedAmount: dec('0'), quantity: 2 },
            L3: { orderId: 'o1', lineTotal: dec('3000'), refundedAmount: dec('0'), quantity: 1 },
        },
        units: [],
        reservations: [],
        history: [],
        orderUpdates: [],
        ...over,
    };
    const snapshot = () => ({
        order: { ...state.order },
        lines: Object.fromEntries(Object.entries(state.lines).map(([k, v]) => [k, { ...v }])),
    });

    const tx = {
        // The guarded UPDATEs. Which statement it is can be read from its SQL text.
        $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const sql = strings.join('?');
            const table = sql.includes('"OrderLine"') ? 'line' : 'order';
            // Whole-order refund (a lost dispute): every balance set to its total.
            if (sql.includes('SET "refundedAmount" = "lineTotal"')) {
                for (const line of Object.values(state.lines)) line.refundedAmount = line.lineTotal;
                return 1;
            }
            if (sql.includes('SET "refundedAmount" = "amount"')) {
                state.order.refundedAmount = state.order.amount;
                return 1;
            }
            const amount = dec(String(values[0]));
            const id = String(values[1]);
            if (sql.includes('GREATEST')) {
                const target = table === 'line' ? state.lines[id] : state.order;
                if (target) target.refundedAmount = Prisma.Decimal.max(dec(0), target.refundedAmount.minus(amount));
                return target ? 1 : 0;
            }
            if (table === 'line') {
                const line = state.lines[id];
                if (!line || line.refundedAmount.plus(amount).greaterThan(line.lineTotal)) return 0;
                line.refundedAmount = line.refundedAmount.plus(amount);
                return 1;
            }
            if (state.order.refundedAmount.plus(amount).greaterThan(state.order.amount)) return 0;
            state.order.refundedAmount = state.order.refundedAmount.plus(amount);
            return 1;
        }),
        orderLine: {
            findFirst: jest.fn(async ({ where }: { where: { id: string; orderId: string } }) => {
                const line = state.lines[where.id];
                return line && line.orderId === where.orderId ? { id: where.id } : null;
            }),
            findMany: jest.fn(async () => Object.keys(state.lines).map((id) => ({ id }))),
            findUniqueOrThrow: jest.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, ...state.lines[where.id]!,
                units: state.units.filter((u) => u.orderLineId === where.id).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()) })),
        },
        order: {
            findUniqueOrThrow: jest.fn(async () => ({ amount: state.order.amount, refundedAmount: state.order.refundedAmount })),
            findFirst: jest.fn(async ({ where }: { where: { status: { in: string[] } } }) =>
                where.status.in.includes(state.order.status) ? { ...state.order } : null),
            updateMany: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
                state.orderUpdates.push(data);
                Object.assign(state.order, data);
                return { count: 1 };
            }),
        },
        inventoryReservation: {
            findMany: jest.fn(async ({ where }: { where: { id?: { in: string[] }; orderId?: string } }) =>
                state.reservations.filter((r) => (where.id ? where.id.in.includes(r.id) : r.orderId === where.orderId)
                    && (where as { status?: { in: string[] } }).status?.in
                        ? (where as { status: { in: string[] } }).status.in.includes(r.status)
                        : where.id ? where.id.in.includes(r.id) : r.orderId === where.orderId)),
            updateMany: jest.fn(async ({ where, data }: { where: { skuId?: { in: string[] }; status: { in: string[] } }; data: { status: string } }) => {
                let count = 0;
                for (const r of state.reservations) {
                    if (where.status.in.includes(r.status) && (!where.skuId || where.skuId.in.includes(r.skuId))) {
                        r.status = data.status;
                        count += 1;
                    }
                }
                return { count };
            }),
        },
        orderStatusHistory: { create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => { state.history.push(data); return data; }) },
    };
    const prisma = {
        ...tx,
        orderLine: tx.orderLine,
        $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
            const before = snapshot();
            try {
                return await fn(tx);
            } catch (error) {
                state.order = before.order;
                state.lines = before.lines;
                throw error;
            }
        }),
    };
    return { repo: new OrderWriteRepository(prisma as never), state, tx };
}

describe('reserveRefund: claiming the balance', () => {
    it('takes the amount out of the line and the order, and says where each stands', async () => {
        const { repo, state } = build();
        const result = await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('400.00') });

        expect(result).toEqual({
            ok: true, orderLineId: 'L1', lineRefunded: '400.00', lineFullyRefunded: false,
            orderRefunded: '400.00', orderFullyRefunded: false,
        });
        expect(state.lines.L1!.refundedAmount.toFixed(2)).toBe('400.00');
        expect(state.lines.L2!.refundedAmount.toFixed(2)).toBe('0.00'); // other lines untouched
        expect(state.order.refundedAmount.toFixed(2)).toBe('400.00');
    });

    it('several refunds on one line add up until the line is gone', async () => {
        const { repo } = build();
        await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('400') });
        const last = await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('600') });
        expect(last).toMatchObject({ ok: true, lineRefunded: '1000.00', lineFullyRefunded: true, orderFullyRefunded: false });
    });

    it('refusing one cent past the line, and nothing changes', async () => {
        const { repo, state } = build();
        const result = await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('1000.01') });
        expect(result).toEqual({ ok: false, reason: 'LINE_BALANCE' });
        expect(state.lines.L1!.refundedAmount.toFixed(2)).toBe('0.00');
        expect(state.order.refundedAmount.toFixed(2)).toBe('0.00');
    });

    it('two refunds racing for the last of a balance: the second is refused', async () => {
        const { repo, state } = build();
        // Each alone fits; together they do not.
        const [first, second] = [
            await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('700') }),
            await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('700') }),
        ];
        expect(first.ok).toBe(true);
        expect(second).toEqual({ ok: false, reason: 'LINE_BALANCE' });
        expect(state.lines.L1!.refundedAmount.toFixed(2)).toBe('700.00');
    });

    it('a line that fits but an order that does not: refused, and the line claim is rolled back', async () => {
        const { repo, state } = build({
            order: { amount: dec('6000'), refundedAmount: dec('5500'), status: 'DELIVERED', shippedAt: null, skuId: null },
        });
        const result = await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L3', amount: dec('600') });
        expect(result).toEqual({ ok: false, reason: 'ORDER_BALANCE' });
        expect(state.lines.L3!.refundedAmount.toFixed(2)).toBe('0.00'); // the line increment did not survive
        expect(state.order.refundedAmount.toFixed(2)).toBe('5500.00');
    });

    it('the order is fully refunded when the last line is', async () => {
        const { repo } = build();
        await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('1000') });
        await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L2', amount: dec('2000') });
        const last = await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L3', amount: dec('3000') });
        expect(last).toMatchObject({ ok: true, orderRefunded: '6000.00', orderFullyRefunded: true, lineFullyRefunded: true });
    });

    it('a line that is not on this order is refused', async () => {
        const { repo, state } = build();
        state.lines.OTHER = { orderId: 'another-order', lineTotal: dec('100'), refundedAmount: dec('0'), quantity: 1 };
        expect(await repo.reserveRefund({ orderId: 'o1', orderLineId: 'OTHER', amount: dec('10') })).toEqual({ ok: false, reason: 'LINE_NOT_FOUND' });
        expect(await repo.reserveRefund({ orderId: 'o1', orderLineId: 'nope', amount: dec('10') })).toEqual({ ok: false, reason: 'LINE_NOT_FOUND' });
    });

    it('with no line named: the order\'s only line, but not a guess among several', async () => {
        const several = build();
        expect(await several.repo.reserveRefund({ orderId: 'o1', orderLineId: null, amount: dec('10') })).toEqual({ ok: false, reason: 'LINE_NOT_FOUND' });

        const single = build({ lines: { ONLY: { orderId: 'o1', lineTotal: dec('6000'), refundedAmount: dec('0'), quantity: 1 } } });
        // (the fake's findMany returns the ids of whatever lines exist)
        expect(await single.repo.reserveRefund({ orderId: 'o1', orderLineId: null, amount: dec('10') })).toMatchObject({ ok: true, orderLineId: 'ONLY' });
    });
});

describe('releaseRefund: giving a claim back', () => {
    it('puts the amount back on the line and the order', async () => {
        const { repo, state } = build();
        await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L2', amount: dec('1500') });
        await repo.releaseRefund({ orderId: 'o1', orderLineId: 'L2', amount: dec('1500') });
        expect(state.lines.L2!.refundedAmount.toFixed(2)).toBe('0.00');
        expect(state.order.refundedAmount.toFixed(2)).toBe('0.00');
    });

    it('never goes below zero, so a repeat cannot corrupt the balance', async () => {
        const { repo, state } = build();
        await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L2', amount: dec('500') });
        await repo.releaseRefund({ orderId: 'o1', orderLineId: 'L2', amount: dec('500') });
        await repo.releaseRefund({ orderId: 'o1', orderLineId: 'L2', amount: dec('500') });
        expect(state.lines.L2!.refundedAmount.toFixed(2)).toBe('0.00');
        expect(state.order.refundedAmount.toFixed(2)).toBe('0.00');
    });

    it('a released amount can be refunded again', async () => {
        const { repo } = build();
        await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('1000') });
        expect((await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('1') })).ok).toBe(false);
        await repo.releaseRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('1000') });
        expect((await repo.reserveRefund({ orderId: 'o1', orderLineId: 'L1', amount: dec('1000') })).ok).toBe(true);
    });
});

describe('findLineUnits', () => {
    it('lists the line\'s units oldest first, marking the ones already let go', async () => {
        const t0 = new Date('2026-12-01T00:00:00Z');
        const { repo } = build({
            units: [
                { id: 'u2', orderLineId: 'L2', skuId: 's2', claimId: 'c2', reservationId: 'r2', createdAt: new Date(t0.getTime() + 1000) },
                { id: 'u1', orderLineId: 'L2', skuId: 's1', claimId: null, reservationId: 'r1', createdAt: t0 },
            ],
            reservations: [
                { id: 'r1', orderId: 'o1', skuId: 's1', status: 'RELEASED' },
                { id: 'r2', orderId: 'o1', skuId: 's2', status: 'COMMITTED' },
            ],
        });
        const found = await repo.findLineUnits({ orderId: 'o1', orderLineId: 'L2' });
        expect(found?.units).toEqual([
            { unitId: 'u1', skuId: 's1', claimId: null, released: true },
            { unitId: 'u2', skuId: 's2', claimId: 'c2', released: false },
        ]);
        expect(found?.quantity).toBe(2);
    });

    it('is null for a line that is not on the order', async () => {
        const { repo } = build();
        expect(await repo.findLineUnits({ orderId: 'o1', orderLineId: 'nope' })).toBeNull();
    });
});

describe('markRefunded: one line at a time', () => {
    const when = new Date('2026-12-04T10:00:00Z');
    const held = (...skus: string[]) => skus.map((skuId, i) => ({ id: `r${i}`, orderId: 'o1', skuId, status: 'COMMITTED' }));

    it('a refund of part of the order leaves it as it was: no REFUNDED, no history row', async () => {
        const { repo, state } = build({ order: { amount: dec('6000'), refundedAmount: dec('1000'), status: 'DELIVERED', shippedAt: new Date(), skuId: null } });
        await expect(repo.markRefunded({ orderId: 'o1', orderLineId: 'L1', refundedAt: when, releaseSkuIds: [] })).resolves.toBe(true);
        expect(state.order.status).toBe('DELIVERED');
        expect(state.history).toHaveLength(0);
    });

    it('becomes REFUNDED only once everything charged has been refunded', async () => {
        const { repo, state } = build({ order: { amount: dec('6000'), refundedAmount: dec('6000'), status: 'DELIVERED', shippedAt: new Date(), skuId: null } });
        await repo.markRefunded({ orderId: 'o1', orderLineId: 'L3', refundedAt: when, refundRequestId: 'rr1', releaseSkuIds: [] });
        expect(state.order.status).toBe('REFUNDED');
        expect(state.history).toEqual([expect.objectContaining({ fromStatus: 'DELIVERED', toStatus: 'REFUNDED', source: 'REFUND' })]);
    });

    it('releases the named units when they came back, and only those', async () => {
        const { repo, state } = build({ reservations: held('s1', 's2', 's3') });
        await repo.markRefunded({ orderId: 'o1', orderLineId: 'L2', refundedAt: when, unitReturned: true, releaseSkuIds: ['s1', 's2'] });
        expect(state.reservations.map((r) => [r.skuId, r.status])).toEqual([
            ['s1', 'RELEASED'], ['s2', 'RELEASED'], ['s3', 'COMMITTED'],
        ]);
    });

    it('does not release a shipped unit that has not been returned', async () => {
        const { repo, state } = build({ reservations: held('s1') });
        await repo.markRefunded({ orderId: 'o1', orderLineId: 'L1', refundedAt: when, unitReturned: false, releaseSkuIds: ['s1'] });
        expect(state.reservations[0]!.status).toBe('COMMITTED');
    });

    it('releases a unit that never shipped, with no return needed', async () => {
        const { repo, state } = build({
            order: { amount: dec('6000'), refundedAmount: dec('1000'), status: 'PAID', shippedAt: null, skuId: null },
            reservations: held('s1'),
        });
        await repo.markRefunded({ orderId: 'o1', orderLineId: 'L1', refundedAt: when, releaseSkuIds: ['s1'] });
        expect(state.reservations[0]!.status).toBe('RELEASED');
    });

    it('releases nothing when no unit is named (a goodwill refund keeps the item)', async () => {
        const { repo, state } = build({
            order: { amount: dec('6000'), refundedAmount: dec('300'), status: 'PAID', shippedAt: null, skuId: null },
            reservations: held('s1'),
        });
        await repo.markRefunded({ orderId: 'o1', orderLineId: 'L1', refundedAt: when, unitReturned: true, releaseSkuIds: [] });
        expect(state.reservations[0]!.status).toBe('COMMITTED');
    });

    it('a single-unit order lets go of the unit it records on itself', async () => {
        const { repo, state } = build({
            order: { amount: dec('1000'), refundedAmount: dec('1000'), status: 'PAID', shippedAt: null, skuId: 's1' },
            reservations: held('s1'),
        });
        await repo.markRefunded({ orderId: 'o1', orderLineId: 'L1', refundedAt: when, releaseSkuIds: ['s1'] });
        expect(state.order.skuId).toBeNull();
        expect(state.order.status).toBe('REFUNDED');
    });

    it('a partial refund that returns the unit still clears Order.skuId (checkout treats a pointed-at unit as sold)', async () => {
        const { repo, state } = build({
            order: { amount: dec('1000'), refundedAmount: dec('600'), status: 'DELIVERED', shippedAt: new Date(), skuId: 's1' },
            reservations: held('s1'),
        });
        await repo.markRefunded({ orderId: 'o1', orderLineId: 'L1', refundedAt: when, unitReturned: true, releaseSkuIds: ['s1'] });
        expect(state.order.skuId).toBeNull();
        expect(state.order.status).toBe('DELIVERED');
    });

    it('an order that is already refunded (or not refundable) is left alone', async () => {
        const { repo, state } = build({ order: { amount: dec('6000'), refundedAmount: dec('6000'), status: 'REFUNDED', shippedAt: null, skuId: null } });
        await expect(repo.markRefunded({ orderId: 'o1', orderLineId: 'L1', refundedAt: when, releaseSkuIds: [] })).resolves.toBe(false);
        expect(state.history).toHaveLength(0);
    });
});

describe('markRefunded: the whole order (a lost dispute)', () => {
    const when = new Date('2026-12-04T10:00:00Z');

    it('refunds every line in full and the order becomes REFUNDED', async () => {
        const { repo, state } = build();
        await repo.markRefunded({ orderId: 'o1', refundedAt: when });
        expect(Object.values(state.lines).every((l) => l.refundedAmount.equals(l.lineTotal))).toBe(true);
        expect(state.order.refundedAmount.toFixed(2)).toBe('6000.00');
        expect(state.order.status).toBe('REFUNDED');
    });

    it('releases every hold of the order when it never shipped, or was returned', async () => {
        const never = build({
            order: { amount: dec('6000'), refundedAmount: dec('0'), status: 'PAID', shippedAt: null, skuId: null },
            reservations: [{ id: 'r1', orderId: 'o1', skuId: 's1', status: 'COMMITTED' }, { id: 'r2', orderId: 'o1', skuId: 's2', status: 'COMMITTED' }],
        });
        await never.repo.markRefunded({ orderId: 'o1', refundedAt: when });
        expect(never.state.reservations.map((r) => r.status)).toEqual(['RELEASED', 'RELEASED']);

        const shipped = build({ reservations: [{ id: 'r1', orderId: 'o1', skuId: 's1', status: 'COMMITTED' }] });
        await shipped.repo.markRefunded({ orderId: 'o1', refundedAt: when });
        expect(shipped.state.reservations[0]!.status).toBe('COMMITTED'); // shipped, not returned: still with the buyer
    });
});
