import { OrderFulfilmentService, unshippableReason } from '../src/service/order-fulfilment.service';
import { assignByScanSchema, assignUnitSchema, unitCandidatesQuerySchema } from '../src/dto/order-fulfilment.dto';
import type {
    FulfilmentOrderRow,
    OrderFulfilmentRepository,
    ScannedUnitRow,
} from '../src/repository/order-fulfilment.repository';

/**
 * Scan-to-assign at packing — docs/orders/order-unit-assignment-api.md.
 * The repository is faked; the transactional swap itself is the repository's
 * job (see order-fulfilment-assign.test.ts and the real-database checks).
 *
 * An order is a list of lines, each a list of units; packing scans one item per unit.
 */

const ORG = 'org-1';
const CALLER = { userId: 'packer-1', organizationIds: [ORG] };
const UNIT_A = '11111111-1111-4111-8111-111111111111';
const UNIT_B = '22222222-2222-4222-8222-222222222222';
const UNIT_C = '33333333-3333-4333-8333-333333333333';

const sku = (n: number, over: Record<string, unknown> = {}) => ({
    id: `sku-${n}`, skuCode: `GRP-${String(n).padStart(6, '0')}`, serialNumber: n, tagId: `TAG-${n}`, variantId: 'v-red-s', ...over,
});

type UnitSpec = { id: string; sku: ReturnType<typeof sku>; assigned?: boolean; reservationId?: string };

function lineRow(over: { id: string; position: number; productId: string; variantId: string | null; label: string; name: string; units: UnitSpec[] }) {
    return {
        id: over.id,
        position: over.position,
        productId: over.productId,
        variantId: over.variantId,
        quantity: over.units.length,
        drop: { groupCode: 'GRP', name: over.name },
        variant: over.variantId ? { label: over.label, variantCode: 'GRP-S-RED' } : null,
        units: over.units.map((u, i) => ({
            id: u.id,
            skuId: u.sku.id,
            reservationId: u.reservationId ?? `res-${u.id}`,
            unitAssignedAt: u.assigned ? new Date('2026-10-14T10:00:00Z') : null,
            unitAssignedById: u.assigned ? 'packer-0' : null,
            sku: u.sku,
            _i: i,
        })),
    };
}

/** One line, one unit: the old shape of an order. */
function order(over: Partial<FulfilmentOrderRow> = {}, units: UnitSpec[] = [{ id: UNIT_A, sku: sku(1) }]): FulfilmentOrderRow {
    const lines = [lineRow({ id: 'line-1', position: 1, productId: 'drop-1', variantId: 'v-red-s', label: 'S / Red', name: 'Tour Tee', units })];
    return build(lines, over);
}

function build(lines: ReturnType<typeof lineRow>[], over: Partial<FulfilmentOrderRow> = {}): FulfilmentOrderRow {
    const allUnits = lines.flatMap((l) => l.units);
    return {
        id: 'order-1',
        publicCode: 'odr0abc',
        status: 'PAID',
        organizationId: ORG,
        productId: 'drop-1',
        variantId: 'v-red-s',
        skuId: allUnits[0]?.skuId ?? null,
        unitAssignedAt: null,
        unitAssignedById: null,
        placedAt: new Date('2026-10-14T09:00:00Z'),
        drop: { groupCode: 'GRP', name: 'Tour Tee' },
        variant: { label: 'S / Red', variantCode: 'GRP-S-RED' },
        sku: allUnits[0]?.sku ?? null,
        inventoryReservations: allUnits.map((u) => ({ id: u.reservationId, skuId: u.skuId, sku: u.sku })),
        lines,
        ...over,
    } as unknown as FulfilmentOrderRow;
}

function unit(over: Partial<ScannedUnitRow> = {}): ScannedUnitRow {
    return {
        id: 'sku-214',
        skuCode: 'GRP-000214',
        serialNumber: 214,
        tagId: 'TAG-214',
        productId: 'drop-1',
        variantId: 'v-red-s',
        isActive: true,
        archivedAt: null,
        claimedStatus: 'UNCLAIMED',
        resaleBlocked: false,
        tagLifecycleState: 'BOUND',
        ...over,
    } as ScannedUnitRow;
}

type Holder = { reason: 'SOLD' | 'HELD'; orderId: string | null; orderPublicCode: string | null; orderStatus: string | null };

function setup(opts: { order?: FulfilmentOrderRow | null; unit?: ScannedUnitRow | null; oldest?: string | null; holder?: Holder | null } = {}) {
    let current = opts.order === undefined ? order() : opts.order;
    const assignCalls: Record<string, unknown>[] = [];
    const candidateCalls: Record<string, unknown>[] = [];
    const events: { name: string; payload: Record<string, unknown> }[] = [];
    const repo = {
        findOrder: async (id: string) => (current && current.id === id ? current : null),
        findUnit: async () => (opts.unit === undefined ? unit() : opts.unit),
        unitHolder: async () => opts.holder ?? null,
        candidates: async (input: Record<string, unknown>) => {
            candidateCalls.push(input);
            return { total: 2, items: [sku(1), sku(214)] };
        },
        findOldestWaiting: async () => (opts.oldest === null ? null : { id: opts.oldest ?? 'order-1' }),
        queue: async () => ({ total: current ? 1 : 0, items: current ? [current] : [] }),
        assign: async (input: Record<string, unknown>) => {
            assignCalls.push(input);
            const scanned = opts.unit ?? unit();
            const now = input.now as Date;
            // What the transaction does: the unit follows the scan, then the order is checked for completeness.
            const lines = current!.lines.map((l) => ({
                ...l,
                units: l.units.map((u) =>
                    u.id === input.unitId
                        ? { ...u, skuId: scanned.id, unitAssignedAt: now, unitAssignedById: input.actorId as string, sku: { id: scanned.id, skuCode: scanned.skuCode, serialNumber: scanned.serialNumber, tagId: scanned.tagId, variantId: scanned.variantId } }
                        : u),
            }));
            const all = lines.flatMap((l) => l.units).every((u) => u.unitAssignedAt !== null);
            const statusChanged = all && input.expectedStatus === 'PAID';
            current = {
                ...current!,
                lines,
                inventoryReservations: current!.inventoryReservations.map((r) =>
                    r.id === input.reservationId ? { ...r, skuId: scanned.id } : r),
                ...(all ? { unitAssignedAt: now, unitAssignedById: input.actorId as string } : {}),
                status: statusChanged ? 'PROCESSING' : current!.status,
            } as FulfilmentOrderRow;
            return { statusChanged, allAssigned: all };
        },
    } as unknown as OrderFulfilmentRepository;
    const service = new OrderFulfilmentService({
        fulfilment: repo,
        eventBus: { publish: async (name: string, payload: Record<string, unknown>) => { events.push({ name, payload }); } } as never,
        logger: { info() { }, warn() { }, error() { } } as never,
    });
    return { service, assignCalls, candidateCalls, events };
}

describe('request schemas', () => {
    it('takes exactly one of tagId / skuCode / serialNumber', () => {
        expect(assignUnitSchema.safeParse({ tagId: 'T' }).success).toBe(true);
        expect(assignUnitSchema.safeParse({ serialNumber: '214' }).success).toBe(true);
        expect(assignUnitSchema.safeParse({}).success).toBe(false);
        expect(assignUnitSchema.safeParse({ tagId: 'T', skuCode: 'S' }).success).toBe(false);
    });

    it('may name the unit the scan is for', () => {
        expect(assignUnitSchema.safeParse({ tagId: 'T', unitId: UNIT_A }).success).toBe(true);
        expect(assignUnitSchema.safeParse({ tagId: 'T', unitId: 'not-a-uuid' }).success).toBe(false);
        expect(unitCandidatesQuerySchema.safeParse({ unitId: UNIT_B }).success).toBe(true);
    });

    it('scan-first refuses a bare serial number (ambiguous without an order)', () => {
        expect(assignByScanSchema.safeParse({ serialNumber: 214 }).success).toBe(false);
        expect(assignByScanSchema.safeParse({ tagId: 'TAG-214' }).success).toBe(true);
    });
});

describe('scan-to-assign: one item', () => {
    it('swaps the placeholder for the scanned unit and confirms it', async () => {
        const { service, assignCalls, events } = setup();
        const result = await service.assign('order-1', { tagId: 'TAG-214', replace: false }, CALLER);

        expect(assignCalls[0]).toMatchObject({
            orderId: 'order-1',
            unitId: UNIT_A,
            reservationId: `res-${UNIT_A}`,
            fromSkuId: 'sku-1',
            toSkuId: 'sku-214',
            expectedStatus: 'PAID',
            actorId: 'packer-1',
        });
        expect(result).toMatchObject({
            unitState: 'ASSIGNED',
            status: 'PROCESSING',
            readyToShip: true,
            unitsTotal: 1,
            unitsAssigned: 1,
            unit: { skuCode: 'GRP-000214', tagId: 'TAG-214' },
        });
        expect(events.map((e) => e.name)).toEqual(['orders.order.unit-assigned', 'orders.order.status-changed']);
        expect(events[0]!.payload).toMatchObject({ previousSkuId: 'sku-1', replaced: false, unitId: UNIT_A, allAssigned: true });
    });

    it('scanning the placeholder itself just confirms it', async () => {
        const { service, assignCalls } = setup({ unit: unit({ id: 'sku-1', skuCode: 'GRP-000001', tagId: 'TAG-001' }) });
        await service.assign('order-1', { tagId: 'TAG-001', replace: false }, CALLER);
        expect(assignCalls[0]).toMatchObject({ fromSkuId: 'sku-1', toSkuId: 'sku-1' });
    });

    it('refuses the wrong variant (Blue M picked for a Red S order)', async () => {
        const { service, assignCalls } = setup({ unit: unit({ variantId: 'v-blue-m' }) });
        await expect(service.assign('order-1', { tagId: 'X', replace: false }, CALLER)).rejects.toMatchObject({
            code: 'ORDERS_WRONG_ITEM',
        });
        expect(assignCalls).toHaveLength(0);
    });

    it('refuses a unit from another drop', async () => {
        const { service } = setup({ unit: unit({ productId: 'drop-2' }) });
        await expect(service.assign('order-1', { tagId: 'X', replace: false }, CALLER)).rejects.toMatchObject({
            code: 'ORDERS_WRONG_ITEM',
        });
    });

    it.each([
        ['archived', { archivedAt: new Date() }],
        ['deactivated', { isActive: false }],
        ['claimed', { claimedStatus: 'CLAIMED' }],
        ['blocked', { resaleBlocked: true }],
        ['untagged', { tagId: null }],
        ['tag lost', { tagLifecycleState: 'LOST' }],
    ])('refuses a %s unit', async (_label, over) => {
        const { service } = setup({ unit: unit(over as Partial<ScannedUnitRow>) });
        await expect(service.assign('order-1', { skuCode: 'GRP-000214', replace: false }, CALLER)).rejects.toMatchObject({
            code: 'ORDERS_UNIT_UNAVAILABLE',
        });
    });

    it('404s an unknown scan', async () => {
        const { service } = setup({ unit: null });
        await expect(service.assign('order-1', { tagId: 'NOPE', replace: false }, CALLER)).rejects.toMatchObject({
            code: 'ORDERS_UNIT_NOT_FOUND',
        });
    });

    it('refuses a second, different scan without replace', async () => {
        const assigned = order({ status: 'PROCESSING', unitAssignedAt: new Date() }, [{ id: UNIT_A, sku: sku(9), assigned: true }]);
        const { service } = setup({ order: assigned });
        await expect(service.assign('order-1', { tagId: 'TAG-214', replace: false }, CALLER)).rejects.toMatchObject({
            code: 'ORDERS_UNIT_ALREADY_ASSIGNED',
        });
    });

    it('replaces with replace: true', async () => {
        const assigned = order({ status: 'PROCESSING', unitAssignedAt: new Date() }, [{ id: UNIT_A, sku: sku(9), assigned: true }]);
        const { service, assignCalls, events } = setup({ order: assigned });
        await service.assign('order-1', { tagId: 'TAG-214', replace: true }, CALLER);
        expect(assignCalls[0]).toMatchObject({ unitId: UNIT_A, fromSkuId: 'sku-9', toSkuId: 'sku-214', expectedStatus: 'PROCESSING' });
        expect(events.map((e) => e.name)).toEqual(['orders.order.unit-assigned']); // no status change
        expect(events[0]!.payload).toMatchObject({ replaced: true });
    });

    it('a repeated scan of the confirmed unit is a no-op', async () => {
        const assigned = order({ status: 'PROCESSING', unitAssignedAt: new Date() }, [{ id: UNIT_A, sku: sku(214), assigned: true }]);
        const { service, assignCalls } = setup({ order: assigned });
        await service.assign('order-1', { tagId: 'TAG-214', replace: false }, CALLER);
        expect(assignCalls).toHaveLength(0);
    });

    it.each(['PENDING_PAYMENT', 'SHIPPED', 'CANCELLED', 'REFUNDED'])('refuses an order that is %s', async (status) => {
        const { service } = setup({ order: order({ status: status as never }) });
        await expect(service.assign('order-1', { tagId: 'TAG-214', replace: false }, CALLER)).rejects.toMatchObject({
            code: 'ORDERS_NOT_ASSIGNABLE',
        });
    });

    it('hides orders of other organizations as 404', async () => {
        const { service } = setup({ order: order({ organizationId: 'org-other' }) });
        await expect(service.get('order-1', CALLER)).rejects.toMatchObject({ code: 'ORDERS_NOT_FOUND' });
    });
});

/** Two shirts on one line and a poster on another: three units, three scans. */
function basket(over: Partial<FulfilmentOrderRow> = {}, assigned: string[] = []): FulfilmentOrderRow {
    const flag = (id: string) => assigned.includes(id);
    return build([
        lineRow({
            id: 'line-1', position: 1, productId: 'drop-1', variantId: 'v-red-s', label: 'S / Red', name: 'Tour Tee',
            units: [
                { id: UNIT_A, sku: sku(1), assigned: flag(UNIT_A) },
                { id: UNIT_B, sku: sku(2), assigned: flag(UNIT_B) },
            ],
        }),
        lineRow({
            id: 'line-2', position: 2, productId: 'drop-2', variantId: null, label: '', name: 'Poster',
            units: [{ id: UNIT_C, sku: sku(30, { variantId: null }), assigned: flag(UNIT_C) }],
        }),
    ], over);
}

const poster = () => unit({ id: 'sku-300', skuCode: 'PST-000300', tagId: 'TAG-300', productId: 'drop-2', variantId: null });

describe('scan-to-assign: several units', () => {
    it('a scan goes to the first unit still waiting that it fits, and the order is not ready yet', async () => {
        const { service, assignCalls, events } = setup({ order: basket() });
        const result = await service.assign('order-1', { tagId: 'TAG-214', replace: false }, CALLER);

        expect(assignCalls[0]).toMatchObject({ unitId: UNIT_A, fromSkuId: 'sku-1', toSkuId: 'sku-214' });
        expect(result).toMatchObject({ status: 'PAID', readyToShip: false, unitsTotal: 3, unitsAssigned: 1, unitState: 'PROVISIONAL' });
        // Nothing moved the order on: that waits for the last unit.
        expect(events.map((e) => e.name)).toEqual(['orders.order.unit-assigned']);
        expect(events[0]!.payload).toMatchObject({ allAssigned: false, orderLineId: 'line-1' });
    });

    it('the second shirt takes the second unit of the line', async () => {
        const { service, assignCalls } = setup({ order: basket({}, [UNIT_A]) });
        await service.assign('order-1', { tagId: 'TAG-215', replace: false }, CALLER);
        expect(assignCalls[0]).toMatchObject({ unitId: UNIT_B });
    });

    it('a poster goes to the poster line, not to a shirt', async () => {
        const { service, assignCalls } = setup({ order: basket(), unit: poster() });
        await service.assign('order-1', { tagId: 'TAG-300', replace: false }, CALLER);
        expect(assignCalls[0]).toMatchObject({ unitId: UNIT_C, toSkuId: 'sku-300' });
    });

    it('the last scan completes the order: PROCESSING, ready to ship, and the status event goes out', async () => {
        const { service, assignCalls, events } = setup({ order: basket({}, [UNIT_A, UNIT_B]), unit: poster() });
        const result = await service.assign('order-1', { tagId: 'TAG-300', replace: false }, CALLER);
        expect(assignCalls[0]).toMatchObject({ unitId: UNIT_C, expectedStatus: 'PAID' });
        expect(result).toMatchObject({ status: 'PROCESSING', readyToShip: true, unitsTotal: 3, unitsAssigned: 3, unitState: 'ASSIGNED' });
        expect(events.map((e) => e.name)).toEqual(['orders.order.unit-assigned', 'orders.order.status-changed']);
        expect(events[0]!.payload).toMatchObject({ allAssigned: true });
    });

    it('an item the order has no unit for is the wrong item', async () => {
        const { service, assignCalls } = setup({ order: basket(), unit: unit({ productId: 'drop-9' }) });
        await expect(service.assign('order-1', { tagId: 'X', replace: false }, CALLER)).rejects.toMatchObject({ code: 'ORDERS_WRONG_ITEM' });
        expect(assignCalls).toHaveLength(0);
    });

    it('names the unit: the scan can go to the second shirt first', async () => {
        const { service, assignCalls } = setup({ order: basket() });
        await service.assign('order-1', { tagId: 'TAG-214', unitId: UNIT_B, replace: false }, CALLER);
        expect(assignCalls[0]).toMatchObject({ unitId: UNIT_B, fromSkuId: 'sku-2' });
    });

    it('a named unit that is not on the order is a 404, and nothing is assigned', async () => {
        const { service, assignCalls } = setup({ order: basket() });
        await expect(
            service.assign('order-1', { tagId: 'TAG-214', unitId: '99999999-9999-4999-8999-999999999999', replace: false }, CALLER),
        ).rejects.toMatchObject({ code: 'ORDERS_UNIT_NOT_FOUND' });
        expect(assignCalls).toHaveLength(0);
    });

    it('a named unit the item does not fit is the wrong item, even if another unit would take it', async () => {
        const { service } = setup({ order: basket(), unit: poster() });
        await expect(service.assign('order-1', { tagId: 'TAG-300', unitId: UNIT_A, replace: false }, CALLER))
            .rejects.toMatchObject({ code: 'ORDERS_WRONG_ITEM' });
    });

    it('scanning an item already on the order, but for another unit, is not a second assignment of it', async () => {
        // sku-2 is the placeholder of unit B. Scanning it confirms unit B.
        const { service, assignCalls } = setup({ order: basket(), unit: unit({ id: 'sku-2', skuCode: 'GRP-000002', tagId: 'TAG-2' }) });
        await service.assign('order-1', { tagId: 'TAG-2', replace: false }, CALLER);
        expect(assignCalls[0]).toMatchObject({ unitId: UNIT_B, fromSkuId: 'sku-2', toSkuId: 'sku-2' });
    });

    it('with every unit of a line assigned, another scan for it needs replace', async () => {
        const full = basket({}, [UNIT_A, UNIT_B]);
        const { service, assignCalls } = setup({ order: full });
        await expect(service.assign('order-1', { tagId: 'TAG-214', replace: false }, CALLER))
            .rejects.toMatchObject({ code: 'ORDERS_UNIT_ALREADY_ASSIGNED' });
        await service.assign('order-1', { tagId: 'TAG-214', unitId: UNIT_B, replace: true }, CALLER);
        expect(assignCalls[0]).toMatchObject({ unitId: UNIT_B });
    });

    it('does not ask who holds an item that is already one of this order\'s own units', async () => {
        const { service, assignCalls } = setup({
            order: basket(),
            unit: unit({ id: 'sku-2', skuCode: 'GRP-000002', tagId: 'TAG-2' }),
            holder: { reason: 'SOLD', orderId: 'order-1', orderPublicCode: 'odr0abc', orderStatus: 'PAID' },
        });
        await service.assign('order-1', { tagId: 'TAG-2', replace: false }, CALLER);
        expect(assignCalls).toHaveLength(1);
    });

    it('a unit whose hold was released (refunded, back in stock) is not part of the parcel', async () => {
        const row = basket();
        // The second shirt came back: its hold is gone.
        row.inventoryReservations = row.inventoryReservations.filter((r) => r.skuId !== 'sku-2');
        const { service } = setup({ order: row });
        const view = await service.get('order-1', CALLER);
        expect(view.unitsTotal).toBe(2);
        expect(view.lines[0]!.units.map((u) => u.unitId)).toEqual([UNIT_A]);
    });
});

describe('scan first', () => {
    it('assigns the scanned unit to the oldest waiting order of its variant', async () => {
        const { service, assignCalls } = setup();
        const result = await service.assignByScan({ tagId: 'TAG-214' }, CALLER);
        expect(assignCalls[0]).toMatchObject({ orderId: 'order-1', toSkuId: 'sku-214' });
        expect(result.unitState).toBe('ASSIGNED');
    });

    it('lands on the right unit of a multi-unit order', async () => {
        const { service, assignCalls } = setup({ order: basket({}, [UNIT_A]), unit: poster() });
        await service.assignByScan({ tagId: 'TAG-300' }, CALLER);
        expect(assignCalls[0]).toMatchObject({ unitId: UNIT_C });
    });

    it('says so when nobody is waiting for that item', async () => {
        const { service } = setup({ oldest: null });
        await expect(service.assignByScan({ tagId: 'TAG-214' }, CALLER)).rejects.toMatchObject({
            code: 'ORDERS_NO_WAITING_ORDER',
        });
    });
});

describe('fulfilment view', () => {
    it('shows a paid, unscanned order as PROVISIONAL with the placeholder unit', async () => {
        const { service } = setup();
        expect(await service.get('order-1', CALLER)).toMatchObject({
            unitState: 'PROVISIONAL',
            readyToShip: false,
            unitsTotal: 1,
            unitsAssigned: 0,
            unit: { skuCode: 'GRP-000001' },
        });
    });

    it('lists every line with its units and their state', async () => {
        const { service } = setup({ order: basket({}, [UNIT_A]) });
        const view = await service.get('order-1', CALLER);
        expect(view.lines.map((l) => [l.position, l.productName, l.quantity, l.units.map((u) => u.state)])).toEqual([
            [1, 'Tour Tee', 2, ['ASSIGNED', 'PROVISIONAL']],
            [2, 'Poster', 1, ['PROVISIONAL']],
        ]);
        expect(view.lines[0]!.units[0]).toMatchObject({ unitId: UNIT_A, unit: { skuCode: 'GRP-000001' }, assignedById: 'packer-0' });
    });

    it('an order whose units are all scanned but not yet PROCESSING is not ready to ship', async () => {
        const row = basket({ unitAssignedAt: new Date() }, [UNIT_A, UNIT_B, UNIT_C]);
        const { service } = setup({ order: row });
        expect(await service.get('order-1', CALLER)).toMatchObject({ unitState: 'ASSIGNED', readyToShip: false });
    });

    it('unshippableReason accepts a clean BOUND unit', () => {
        expect(unshippableReason(unit())).toBeNull();
    });
});

describe('a unit that is already sold or held', () => {
    it('says which order has it, and never starts the swap', async () => {
        const { service, assignCalls } = setup({
            holder: { reason: 'SOLD', orderId: 'order-9', orderPublicCode: 'odr0zzz', orderStatus: 'SHIPPED' },
        });
        const error = await service.assign('order-1', { tagId: 'TAG-214', replace: false }, CALLER).catch((e) => e);
        expect(error.code).toBe('ORDERS_UNIT_UNAVAILABLE');
        expect(error.message).toBe('GRP-000214 is already sold: it is the unit of order odr0zzz (SHIPPED).');
        expect(error.details).toMatchObject({ reason: 'SOLD', orderPublicCode: 'odr0zzz', orderStatus: 'SHIPPED' });
        expect(assignCalls).toHaveLength(0);
    });

    it('names a live hold too', async () => {
        const { service } = setup({
            holder: { reason: 'HELD', orderId: 'order-8', orderPublicCode: 'odr0yyy', orderStatus: 'PENDING_PAYMENT' },
        });
        const error = await service.assign('order-1', { tagId: 'TAG-214', replace: false }, CALLER).catch((e) => e);
        expect(error.message).toBe('GRP-000214 is held for order odr0yyy (PENDING_PAYMENT).');
    });

    it('does not ask about the unit already held for this order', async () => {
        const { service, assignCalls } = setup({
            unit: unit({ id: 'sku-1', skuCode: 'GRP-000001', tagId: 'TAG-001' }),
            holder: { reason: 'SOLD', orderId: 'order-1', orderPublicCode: 'odr0abc', orderStatus: 'PAID' },
        });
        await service.assign('order-1', { tagId: 'TAG-001', replace: false }, CALLER);
        expect(assignCalls).toHaveLength(1);
    });
});

describe('GET /admin/orders/:orderId/unit(s)/candidates', () => {
    it('asks for this drop and variant, keeps the held unit in, and flags it', async () => {
        const { service, candidateCalls } = setup();
        const result = await service.candidates('order-1', { page: 2, limit: 10, search: '214' }, CALLER);
        expect(candidateCalls[0]).toMatchObject({
            productId: 'drop-1', variantId: 'v-red-s', heldSkuId: 'sku-1', search: '214', skip: 10, take: 10,
        });
        expect(result.items.map((i) => [i.skuCode, i.heldForThisOrder])).toEqual([
            ['GRP-000001', true],
            ['GRP-000214', false],
        ]);
    });

    it('lists for the first unit still waiting, or for the unit it is told', async () => {
        const waiting = setup({ order: basket({}, [UNIT_A, UNIT_B]) });
        await waiting.service.candidates('order-1', { page: 1, limit: 20 }, CALLER);
        expect(waiting.candidateCalls[0]).toMatchObject({ productId: 'drop-2', variantId: null, heldSkuId: 'sku-30' });

        const named = setup({ order: basket() });
        await named.service.candidates('order-1', { page: 1, limit: 20, unitId: UNIT_B }, CALLER);
        expect(named.candidateCalls[0]).toMatchObject({ productId: 'drop-1', variantId: 'v-red-s', heldSkuId: 'sku-2' });
    });

    it('refuses an order that cannot take a unit, and hides other organizations', async () => {
        const shipped = setup({ order: order({ status: 'SHIPPED' }) });
        await expect(shipped.service.candidates('order-1', { page: 1, limit: 20 }, CALLER))
            .rejects.toMatchObject({ code: 'ORDERS_NOT_ASSIGNABLE' });
        const noHold = setup({ order: order({ inventoryReservations: [] }) });
        await expect(noHold.service.candidates('order-1', { page: 1, limit: 20 }, CALLER))
            .rejects.toMatchObject({ code: 'ORDERS_NOT_ASSIGNABLE' });
        const elsewhere = setup({ order: order({ organizationId: 'org-2' }) });
        await expect(elsewhere.service.candidates('order-1', { page: 1, limit: 20 }, CALLER))
            .rejects.toMatchObject({ code: 'ORDERS_NOT_FOUND' });
    });
});
